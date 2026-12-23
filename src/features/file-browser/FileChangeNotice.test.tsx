import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileChangeNotice } from './FileChangeNotice';
import type { OpenFile } from './types';

const OLD = 'one\ntwo\nthree\n';
const file: OpenFile = {
  path: 'notes/plan.md', name: 'plan.md', content: 'one\ntwo\nTHREE\n', savedContent: OLD, dirty: true, locked: false, mtime: 1, loading: false,
  changedOnDisk: true, diskChanges: 1,
};
const onGoOn = vi.fn();
const onTakeNew = vi.fn();
const onSave = vi.fn();
const notice = (rest: Partial<OpenFile> = {}, by: string | null = null) => (
  <FileChangeNotice file={{ ...file, ...rest }} agentId="atlas" by={by} onGoOn={onGoOn} onTakeNew={onTakeNew} onSave={onSave} />
);
const answer = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
const onDisk = (content: string, mtime = 7) => vi.mocked(fetch).mockResolvedValue(answer({ ok: true, content, mtime }));

describe('FileChangeNotice', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('shows what changed on disk and puts both together, unsaved', async () => {
    onDisk('ONE\ntwo\nthree\n');
    render(notice());
    expect(await screen.findByRole('alert')).toHaveTextContent('It touched other lines than you did:');
    expect(fetch).toHaveBeenCalledWith('/api/files/read?path=notes%2Fplan.md&agentId=atlas', expect.anything());
    await userEvent.click(screen.getByRole('button', { name: 'Keep both' }));
    expect(onGoOn).toHaveBeenCalledWith('notes/plan.md', { content: 'ONE\ntwo\nthree\n', mtime: 7, source: 'local' }, 'ONE\ntwo\nTHREE\n');
    expect(onSave).not.toHaveBeenCalled();
  });

  it('does not offer that when both changed the same line', async () => {
    onDisk('one\ntwo\n3\n');
    render(notice({}, 'Atlas'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/^Atlas changed this file .*It touched a line you changed as well:/);
    expect(screen.queryByRole('button', { name: 'Keep both' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Keep mine' }));
    expect(onGoOn).toHaveBeenCalledWith('notes/plan.md', expect.objectContaining({ mtime: 7 }));
    await userEvent.click(screen.getByRole('button', { name: "Take Atlas's version" }));
    expect(onTakeNew).toHaveBeenCalledWith('notes/plan.md');
  });

  it('reads the newest version for every change that was noticed', async () => {
    onDisk('ONE\ntwo\nthree\n');
    const { rerender } = render(notice());
    expect(await screen.findByText('ONE')).toBeInTheDocument();
    onDisk('Uno\ntwo\nthree\n', 8);
    rerender(notice({ diskChanges: 2 }));
    expect(await screen.findByText('Uno')).toBeInTheDocument();
  });

  it('says nothing when it reads the same there, and saves when it was a save that met it', async () => {
    onDisk(OLD);
    const { unmount } = render(notice());
    await waitFor(() => expect(onGoOn).toHaveBeenCalledWith('notes/plan.md', expect.objectContaining({ content: OLD, mtime: 7 })));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onSave).not.toHaveBeenCalled();
    unmount();
    render(notice({ changedAtSave: true }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('notes/plan.md'));
  });

  it('says that the file was deleted, and goes on as a new one', async () => {
    vi.mocked(fetch).mockResolvedValue(answer({ ok: false, error: 'File not found' }, 404));
    render(notice());
    expect(await screen.findByRole('alert')).toHaveTextContent('This file was deleted, after you opened it. Your text is only here now.');
    await userEvent.click(screen.getByRole('button', { name: 'Keep mine' }));
    expect(onGoOn).toHaveBeenCalledWith('notes/plan.md', { content: '', mtime: null });
  });

  it('offers no choice between versions while the new one cannot be read', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(answer({ ok: false, error: 'Permission denied' }, 500));
    render(notice());
    expect(await screen.findByRole('alert')).toHaveTextContent('The new version could not be read. Permission denied.');
    expect(screen.queryByRole('button', { name: 'Keep mine' })).toBeNull();
    onDisk('ONE\ntwo\nthree\n');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Keep mine' })).toBeInTheDocument();
  });
});
