import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KanbanQuickView } from './KanbanQuickView';

describe('Workspace task preview', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('does not mistake a pending or failed first read for an empty board', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 503 })));
    render(<KanbanQuickView onOpenBoard={vi.fn()} onOpenTask={vi.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent(/Loading tasks/);
    expect(screen.queryByText(/0 active/)).toBeNull();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load tasks. HTTP 503');
    expect(screen.queryByText(/0 active|No active tasks/)).toBeNull();
  });

  it('reads only while active, counts overflow and distinguishes a completed run from task approval', async () => {
    const user = userEvent.setup();
    const review = { id: 'r', status: 'review', title: 'Approve preview', assignee: 'agent:kim', run: { status: 'done' } };
    const items = [
      ...Array.from({ length: 6 }, (_, i) => ({ id: String(i), title: 'Check ' + i, columnOrder: i, status: 'todo' })),
      { id: 'a', status: 'in-progress', title: 'Test mobile', run: { status: 'running' } },
      review,
      { id: 'd', status: 'done', title: 'Published' },
    ];
    const read = vi.fn().mockResolvedValue(Response.json({ items }));
    vi.stubGlobal('fetch', read);
    const props = { onOpenBoard: vi.fn(), onOpenTask: vi.fn() };
    const { rerender } = render(<KanbanQuickView {...props} active={false} />);
    expect(read).not.toHaveBeenCalled();
    rerender(<KanbanQuickView {...props} active />);
    expect(await screen.findByText('8 active')).toBeInTheDocument();
    expect(screen.getByText('+1 more')).toBeInTheDocument();
    expect(screen.queryByText(/Check 5|Published/)).toBeNull();
    expect(screen.getByRole('img', { name: 'Running' })).toBeVisible();
    const task = screen.getByRole('button', { name: /Approve preview/ });
    expect(within(task).getByRole('img', { name: 'Waiting on you' })).toBeVisible();
    expect(task).toHaveTextContent('kim');
    await user.click(task);
    expect(props.onOpenTask).toHaveBeenCalledWith(review);
    await user.click(screen.getByRole('button', { name: 'Open board' }));
    expect(props.onOpenBoard).toHaveBeenCalledOnce();
  });
});
