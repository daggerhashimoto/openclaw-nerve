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
});
