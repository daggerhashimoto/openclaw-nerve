import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { RecentWorkspaces } from '@/features/workspace/recentWorkspaces';
import type { TreeSnapshot } from '@/features/file-browser/hooks/useFileTree';
import { BOARD_TASKS, BoardReads, taskReads } from '@/features/kanban/lib/boardReads';
import type { KanbanTask } from '@/features/kanban/types';
import { CommandPalette } from './CommandPalette';
import { searchLoaded, workspaceResults, visiblePaths, type WorkspaceSearch } from './workspaceResults';
import type { Command } from './types';

function scope(): WorkspaceSearch {
  return {
    agent: 'studio', room: 'agent:studio:main', visibleRooms: new Set(['agent:studio:main']),
    tree: new RecentWorkspaces<TreeSnapshot>(), showTasks: false, openPaths: ['docs/release.md'],
    memories: [{ type: 'item', text: 'Release' }, { type: 'item', text: 'Release failed', failed: true }],
    messages: [{ role: 'assistant', rawText: 'Check the release', html: '', timestamp: new Date(), msgId: '12' }],
    onMessage: vi.fn(), onPath: vi.fn(), onTask: vi.fn(), onMemory: vi.fn(),
  };
}

describe('Night search', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('drops denied or hidden sources independently, including cached rows', () => {
    const source = { ...scope(), memoriesFailed: true };
    const tasks = [{ id: 'a', title: 'Release backlog', status: 'todo' }] as KanbanTask[];
    const denied = searchLoaded([], 'release', source, { files: 'denied', tasks });
    expect(denied.map(row => row.category)).toEqual(['messages']);
    const visible = { ...source, showTasks: true };
    expect(searchLoaded([], 'backlog', visible, { tasks }).map(row => row.label)).toEqual(['Release backlog']);
    expect(searchLoaded([], 'backlog', visible, { tasks: 'unavailable' })).toEqual([]);
    expect(searchLoaded([], 'release', visible, { files: 'unavailable', tasks: 'unavailable' })
      .map(row => row.category)).toEqual(['messages', 'paths']);
  });

  it('filters slow responses with the latest term and forgets the previous agent', async () => {
    vi.useFakeTimers();
    let release!: (response: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>(resolve => { release = resolve; }));
    vi.stubGlobal('fetch', fetch);
    const source = scope();
    const view = render(<CommandPalette open workspace={source} commands={[]} onClose={vi.fn()} />);
    const input = screen.getByRole('textbox');
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: 'earlier' } });
    await act(() => vi.advanceTimersByTimeAsync(300));
    fireEvent.change(input, { target: { value: 'later' } });
    await act(async () => {
      release(Response.json({ ok: true, scope: 'top-level', paths: ['earlier.txt', 'later.txt'], truncated: false }));
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('/api/files/paths?agentId=studio', expect.anything());
    expect(screen.queryByText('earlier.txt')).toBeNull();
    expect(screen.getByText('later.txt')).toBeInTheDocument();
    expect(screen.getByText(/Top-level files/)).toBeInTheDocument();
    view.rerender(<CommandPalette open workspace={{ ...source, agent: 'guest' }} commands={[]} onClose={vi.fn()} />);
    expect(screen.queryByText('later.txt')).toBeNull();
    view.unmount();
  });

  it('continues to observe the board after the initial read deadline until the search closes', async () => {
    vi.useFakeTimers();
    let title = 'Launch meeting';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === BOARD_TASKS
      ? Response.json({ items: [{ id: 'meeting', title, status: 'todo' }] })
      : Response.json({ ok: true, scope: 'workspace', paths: [], truncated: false })));
    const source = { ...scope(), showTasks: true };
    const view = render(<CommandPalette open workspace={source} commands={[]} onClose={vi.fn()} />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'launch' } });
    await act(() => vi.advanceTimersByTimeAsync(10_500));
    expect(screen.getByText('Launch meeting')).toBeVisible();
    title = 'Planning meeting';
    await act(async () => { await taskReads.read(BOARD_TASKS, new AbortController().signal); });
    expect(screen.queryByText('Launch meeting')).toBeNull();
    fireEvent.change(input, { target: { value: 'planning' } });
    expect(screen.getByText('Planning meeting')).toBeVisible();
    view.unmount();
    expect(taskReads.loadedRows()).toEqual([]);
  });

  it('restores task matches after a failed read and a successful unchanged board poll', async () => {
    vi.useFakeTimers();
    const board = vi.fn()
      .mockResolvedValueOnce(Response.json({ items: [{ id: 'meeting', title: 'Launch meeting', status: 'todo' }] }, { headers: { ETag: '"v1"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === BOARD_TASKS
      ? board() : Response.json({ ok: true, scope: 'workspace', paths: [], truncated: false })));
    const onChange = vi.fn();
    const stop = taskReads.observe(BOARD_TASKS, onChange);
    const read = () => taskReads.read(BOARD_TASKS, new AbortController().signal);
    try {
      await read();
      const source = { ...scope(), showTasks: true };
      const view = render(<CommandPalette open workspace={source} commands={[]} onClose={vi.fn()} />);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'launch' } });
      await act(() => vi.advanceTimersByTimeAsync(10_500));
      expect(screen.getByText(/Tasks unavailable/)).toBeInTheDocument();
      expect(screen.queryByText('Launch meeting')).toBeNull();
      await act(async () => { await read(); });
      expect(screen.getByText('Launch meeting')).toBeVisible();
      expect(screen.queryByText(/Tasks unavailable/)).toBeNull();
      expect(onChange).toHaveBeenCalledOnce();
      expect(board).toHaveBeenCalledTimes(3);
      view.unmount();
    } finally {
      stop();
    }
  });

  it('reads only one older page on request and selects the exact matching message', () => {
    const history = { more: true, state: 'idle' as const, read: vi.fn(() => true) };
    const source = { ...scope(), history };
    const view = render(<CommandPalette open workspace={source} commands={[]} onClose={vi.fn()} />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'archive' } });
    expect(history.read).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Search one older page/ }));
    expect(history.read).toHaveBeenCalledOnce();
    const message = { ...source.messages[0], msgId: 'older', rawText: 'Archive entry' };
    const next = { ...source, messages: [message, ...source.messages], history: { ...history, more: false } };
    view.rerender(<CommandPalette open workspace={next} commands={[]} onClose={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /Search one older page/ })).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(source.onMessage).toHaveBeenCalledWith(message, 'archive');
    expect(history.read).toHaveBeenCalledOnce();
  });

  it('ranks exact labels first, excludes hidden rows and routes each match without firing other actions', () => {
    const source = scope();
    const jump = vi.fn();
    const commands: Command[] = [
      { id: 'session-agent:studio:main', label: 'Release agent', category: 'sessions', action: jump },
      { id: 'session-agent:private:main', label: 'Release hidden', category: 'sessions', action: vi.fn() },
    ];
    const results = workspaceResults(commands, '  Release ', {
      ...source, paths: source.openPaths, tasks: [{ id: 'work', status: 'todo', title: 'Check release notes' } as KanbanTask],
    });
    expect(results.map(row => row.category)).toEqual(['memories', 'agents', 'messages', 'paths', 'tasks']);
    expect(results[0].exact).toBe(true);
    expect(source.onMemory).not.toHaveBeenCalled();
    results.forEach(row => row.action());
    expect(source.onMemory).toHaveBeenCalledWith(source.memories[0]);
    expect(source.onMessage).toHaveBeenCalledWith(source.messages[0], 'Release');
    expect(source.onPath).toHaveBeenCalledWith('docs/release.md');
    expect(source.onTask).toHaveBeenCalledWith('work');
    expect(jump).toHaveBeenCalledTimes(1);
  });

  it.each(['İ', 'A'])('shows the matched word after a long %s prefix in messages and memories', (letter) => {
    const source = scope();
    const text = letter.repeat(100) + 'Needle' + 'x'.repeat(200);
    const rows = workspaceResults([], 'needle', {
      ...source, paths: [], messages: [{ ...source.messages[0], rawText: text }], memories: [{ type: 'item', text }],
    });
    expect(rows.map(row => row.category)).toEqual(['messages', 'memories']);
    for (const row of rows) expect(row.label).toContain(letter.repeat(32) + 'Needle');
  });

  it('uses only the active agent listing and excludes hidden paths and a hidden board', () => {
    const source = scope();
    const entries = [{ type: 'file' as const, path: 'release.txt', name: 'release.txt' }];
    source.tree.put('/api/files/tree?depth=1&agentId=other', { entries, workspaceInfo: null });
    source.tree.put('/api/files/tree?depth=1&agentId=studio&showHidden=true', { entries, workspaceInfo: null });
    expect(searchLoaded([], 'release.txt', source)).toEqual([]);
    source.tree.put('/api/files/tree?depth=1&agentId=studio', { entries, workspaceInfo: null });
    expect(searchLoaded([], 'release.txt', source).map(row => row.label)).toEqual(['release.txt']);
    expect(visiblePaths([{ type: 'directory', path: '.private', name: '.private', children: entries }], ['.other'])).toEqual([]);
    expect(searchLoaded([], 'release', source).some(row => row.category === 'tasks')).toBe(false);
  });

  it('includes previewable binary files but excludes hidden files and opaque binaries', () => {
    const files = ['logo.png', 'brief.pdf', 'demo.mp4', 'intro.mp3'];
    const entries = [...files, '.secret.png', 'dump.bin'].map(name => ({
      type: 'file' as const, name, path: name, binary: true,
    }));
    expect(visiblePaths(entries, [])).toEqual(files);
  });

  it('matches only the newest task snapshot and distinguishes a reused slug', () => {
    const source = scope();
    const old = { id: 'work', creationId: 'one', title: 'Old title', createdAt: 10, updatedAt: 10, version: 1, status: 'todo' } as KanbanTask;
    const latest = { ...old, title: 'Final title', version: 5, updatedAt: 20, status: 'done' };
    const replacement = { ...old, title: latest.title, creationId: 'two', createdAt: 30, updatedAt: 30 };
    const results = (tasks: KanbanTask[], query: string) => workspaceResults([], query, { ...source, paths: [], tasks });
    expect(results([old, latest], 'Old title')).toEqual([]);
    const [current] = results([latest, old], 'Final title');
    expect(current.detail).toContain('done');
    const loaded = { ...source, showTasks: true, loadedTasks: [latest] };
    expect(searchLoaded([], 'Final title', loaded, { tasks: [old] })[0].detail).toContain('done');
    expect(searchLoaded([], 'Final title', loaded, { tasks: [] })).toEqual([]);
    const rows = results([replacement, latest], 'Final title');
    expect(rows).toHaveLength(1);
    expect(rows[0].detail).toContain('todo');
    expect(rows[0].id).not.toBe(current.id);
    rows[0].action();
    expect(source.onTask).toHaveBeenCalledWith('work');
  });

  it('updates an open query on a late tree read and keeps mounted results after cache expiry', () => {
    const workspace = scope();
    const listing = '/api/files/tree?depth=1&agentId=studio';
    const view = { entries: [{ type: 'file' as const, path: 'late.txt', name: 'late.txt' }], workspaceInfo: null };
    render(<CommandPalette open workspace={workspace} commands={[]} onClose={vi.fn()} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'late.txt' } });
    expect(screen.queryByText('late.txt')).toBeNull();
    let unmount!: () => void;
    act(() => {
      workspace.tree.put(listing, view);
      unmount = workspace.tree.mount(listing, view);
    });
    expect(screen.getByText('late.txt')).toBeVisible();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 121_000);
    try {
      expect(workspace.tree.get(listing)).toBeUndefined();
      expect(searchLoaded([], 'late.txt', workspace)).toHaveLength(1);
      act(unmount);
      expect(screen.queryByText('late.txt')).toBeNull();
    } finally {
      now.mockRestore();
    }
  });

  it('publishes loaded board snapshots without starting or retaining a board read', async () => {
    const reads = new BoardReads<string>(async () => ({ rows: ['Ready'] }));
    const stop = reads.observe('board', vi.fn());
    const notify = vi.fn();
    const unwatch = reads.watchLoaded(notify);
    expect(reads.loadedRows()).toEqual([]);
    await reads.read('board', new AbortController().signal);
    expect(reads.loadedRows()).toEqual(['Ready']);
    expect(reads.loadedRows()).toBe(reads.loadedRows());
    stop();
    expect(reads.loadedRows()).toEqual([]);
    expect(notify).toHaveBeenCalledTimes(2);
    unwatch();
  });

  it('preserves the selected action under Enter when an exact match arrives above it', () => {
    const workspace = scope();
    const earlier = { ...workspace, memories: [] };
    const close = vi.fn();
    const view = render(<CommandPalette open workspace={earlier} commands={[]} onClose={close} />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'release' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    view.rerender(<CommandPalette open workspace={workspace} commands={[]} onClose={close} />);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(workspace.onPath).toHaveBeenCalledWith('docs/release.md');
    expect(workspace.onMessage).not.toHaveBeenCalled();
    expect(workspace.onMemory).not.toHaveBeenCalled();
  });

  it('keeps a selected memory through a refresh that returns new objects', () => {
    const source = scope();
    const view = render(<CommandPalette open workspace={source} commands={[]} onClose={vi.fn()} />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'release' } });
    const refreshed = source.memories.map(item => ({ ...item }));
    view.rerender(<CommandPalette open workspace={{ ...source, memories: refreshed }} commands={[]} onClose={vi.fn()} />);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(source.onMemory).toHaveBeenCalledWith(refreshed[0]);
  });

  it('pages broad file searches without hiding other sources or closing the palette', () => {
    const source = scope();
    source.openPaths = Array.from({ length: 1000 }, (_, i) => 'release-' + i + '.ts');
    const close = vi.fn();
    render(<CommandPalette open workspace={source} commands={[]} onClose={close} />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'release' } });
    expect(screen.getAllByText(/^Editor ·/)).toHaveLength(30);
    expect(screen.getByText(/^Memory ·/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Show more files' }));
    expect(close).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
    expect(screen.getAllByText(/^Editor ·/)).toHaveLength(60);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(source.onPath).toHaveBeenCalledWith('release-30.ts');
  });

  it('does nothing on Enter when the selected row disappears', () => {
    const workspace = scope();
    const close = vi.fn();
    const view = render(<CommandPalette open workspace={workspace} commands={[]} onClose={close} />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'release' } });
    view.rerender(<CommandPalette open workspace={{ ...workspace, memories: [] }} commands={[]} onClose={close} />);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(close).not.toHaveBeenCalled();
  });
});
