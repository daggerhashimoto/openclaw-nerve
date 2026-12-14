import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { KanbanBoard } from './KanbanBoard';
import type { KanbanTask } from './types';

function makeTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id: 'task-1',
    title: 'Chase the contract',
    status: 'blocked',
    priority: 'normal',
    createdBy: 'operator',
    createdAt: 1,
    updatedAt: 2,
    version: 1,
    labels: [],
    columnOrder: 0,
    feedback: [],
    ...overrides,
  };
}

function renderBoard(props: Partial<React.ComponentProps<typeof KanbanBoard>> = {}) {
  const onClearFilters = vi.fn();
  const onCreateTask = vi.fn();
  render(
    <KanbanBoard
      tasksByStatus={() => []}
      onCardClick={vi.fn()}
      loading={false}
      error={null}
      onRetry={vi.fn()}
      hasAnyTasks={false}
      filtersActive={false}
      onClearFilters={onClearFilters}
      onCreateTask={onCreateTask}
      reorderTask={vi.fn()}
      {...props}
    />,
  );
  return { onClearFilters, onCreateTask };
}

describe('KanbanBoard', () => {
  it('keeps full lane counts while expanding a long column independently', async () => {
    const backlog = Array.from({ length: 51 }, (_, i) => makeTask({ id: 'b-' + i, status: 'backlog', title: 'Card ' + i }));
    const review = makeTask({ status: 'review', title: 'Pending review' });
    renderBoard({
      hasAnyTasks: true,
      boardColumns: ['backlog', 'review'],
      tasksByStatus: status => status === 'review' ? [review] : backlog,
    });
    expect(screen.getByText('51')).toBeInTheDocument();
    expect(screen.getByText('Pending review')).toBeInTheDocument();
    expect(screen.queryByText('Card 50')).toBeNull();
    await userEvent.setup().click(screen.getByRole('button', { name: /Show 1 more/ }));
    expect(screen.getByText('Card 50')).toBeInTheDocument();
  });

  it('opens the selected page with a way back to earlier cards', async () => {
    const tasks = Array.from({ length: 112 }, (_, i) => makeTask({ id: 'b-' + i, status: 'backlog', title: 'Card ' + i }));
    renderBoard({ night: true, selectedId: 'b-50', hasAnyTasks: true, boardColumns: ['backlog'], tasksByStatus: () => tasks });
    expect(screen.getByText('Card 50')).toBeVisible();
    expect(screen.queryByText('Card 49')).toBeNull();
    expect(screen.queryByText('Card 100')).toBeNull();
    await userEvent.setup().click(screen.getByRole('button', { name: /Show 50 earlier/ }));
    expect(screen.getByText('Card 49')).toBeVisible();
    await userEvent.setup().click(screen.getByRole('button', { name: /Show 12 more/ }));
    expect(screen.getByText('Card 111')).toBeVisible();
  });

  it('says the board is empty when there are no tasks and no filter', () => {
    renderBoard();

    expect(screen.getByText('No tasks yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New task' })).toBeInTheDocument();
  });

  it('says nothing matches, not that the board is empty, when a filter finds no tasks', async () => {
    const user = userEvent.setup();
    const { onClearFilters } = renderBoard({ filtersActive: true });

    expect(screen.getByText('No tasks match')).toBeInTheDocument();
    expect(screen.queryByText('No tasks yet')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(onClearFilters).toHaveBeenCalledTimes(1);
  });

  it('titles each column by the title in the board config', () => {
    const task = makeTask();
    renderBoard({
      hasAnyTasks: true,
      boardColumns: ['todo', 'blocked'],
      columns: [
        { key: 'todo', title: 'Up next', visible: true },
        { key: 'blocked', title: 'Blocked on legal', visible: true },
      ],
      tasksByStatus: (status) => (status === 'blocked' ? [task] : []),
    });

    expect(screen.getByText('Up next')).toBeInTheDocument();
    expect(screen.getByText('Blocked on legal')).toBeInTheDocument();
    expect(screen.getByText('Chase the contract')).toBeInTheDocument();
  });

  it('shows a configured column title exactly as typed, not in sentence case', () => {
    renderBoard({
      hasAnyTasks: true,
      boardColumns: ['todo', 'waiting-for-github', 'qa'],
      columns: [
        { key: 'todo', title: 'To-do for Q3', visible: true },
        { key: 'waiting-for-github', title: 'Waiting for GitHub', visible: true },
        { key: 'qa', title: 'QA Sign Off', visible: true },
      ],
      tasksByStatus: () => [],
    });

    expect(screen.getByText('To-do for Q3')).toBeInTheDocument();
    expect(screen.getByText('Waiting for GitHub')).toBeInTheDocument();
    expect(screen.queryByText('Waiting for github')).not.toBeInTheDocument();
    expect(screen.getByText('QA Sign Off')).toBeInTheDocument();
  });

  it('sets the stock titles of the built-in columns in sentence case', () => {
    renderBoard({
      hasAnyTasks: true,
      boardColumns: ['todo', 'in-progress'],
      columns: [
        { key: 'todo', title: 'To Do', visible: true },
        { key: 'in-progress', title: 'In Progress', visible: true },
      ],
      tasksByStatus: () => [],
    });

    expect(screen.getByText('To do')).toBeInTheDocument();
    expect(screen.getByText('In progress')).toBeInTheDocument();
  });

  it('names a column with no configured title from its key, in sentence case', () => {
    renderBoard({
      hasAnyTasks: true,
      boardColumns: ['todo', 'needs-review'],
      tasksByStatus: () => [],
    });

    expect(screen.getByText('To do')).toBeInTheDocument();
    expect(screen.getByText('Needs review')).toBeInTheDocument();
  });

  it('opens a focused card with Enter instead of picking it up for dragging', async () => {
    const task = makeTask({ status: 'review' });
    const onCardClick = vi.fn();
    renderBoard({ tasksByStatus: status => status === task.status ? [task] : [], hasAnyTasks: true, onCardClick });
    screen.getByText(task.title).closest('button')!.focus();
    await userEvent.setup().keyboard('{Enter}');
    expect(onCardClick).toHaveBeenCalledWith(task);
  });

  it('distinguishes a finished run awaiting review from an accepted task', () => {
    const run = { status: 'done' as const, sessionKey: 'agent:linus:main', startedAt: 1, endedAt: 2 };
    const review = makeTask({ id: 'pending', status: 'review', run });
    const accepted = makeTask({ id: 'accepted', status: 'done', run });
    renderBoard({
      tasksByStatus: status => [review, accepted].filter(task => task.status === status),
      hasAnyTasks: true,
    });
    const label = screen.getByText('Run finished · Awaiting review');
    expect(label).toBeVisible();
    expect(label).not.toHaveClass('hidden');
  });
});
