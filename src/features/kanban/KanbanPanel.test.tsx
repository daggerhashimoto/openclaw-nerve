import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { KanbanTask } from './types';

const board = vi.hoisted(() => ({
  tasks: [] as KanbanTask[],
  loading: false,
  filters: { q: '', priority: [] as string[], assignee: '', labels: [] as string[] },
  setFilters: vi.fn(),
  updateTask: vi.fn(),
  executeTask: vi.fn(),
  approveTask: vi.fn(),
  rejectTask: vi.fn(),
  abortTask: vi.fn(),
}));

vi.mock('./hooks/useKanban', () => ({
  useKanban: () => ({
    tasks: board.tasks,
    loading: board.loading,
    error: null,
    filters: board.filters,
    setFilters: board.setFilters,
    fetchTasks: vi.fn(),
    createTask: vi.fn(),
    updateTask: board.updateTask,
    deleteTask: vi.fn(),
    reorderTask: vi.fn(),
    tasksByStatus: {},
    statusCounts: {},
    boardColumns: [],
    executeTask: board.executeTask,
    approveTask: board.approveTask,
    rejectTask: board.rejectTask,
    abortTask: board.abortTask,
  }),
}));

vi.mock('./hooks/useProposals', () => ({
  useProposals: () => ({
    proposals: [],
    pendingCount: 0,
    loading: false,
    approveProposal: vi.fn(),
    rejectProposal: vi.fn(),
  }),
}));

vi.mock('./KanbanHeader', () => ({ KanbanHeader: () => null }));
vi.mock('./KanbanBoard', () => ({
  KanbanBoard: ({ onCardClick, filtersActive, onClearFilters }: {
    onCardClick: (task: KanbanTask) => void;
    filtersActive: boolean;
    onClearFilters: () => void;
  }) => (
    <>
      {board.tasks.map((t) => (
        <button key={t.id} onClick={() => onCardClick(t)}>open {t.id}</button>
      ))}
      {filtersActive && <button onClick={onClearFilters}>Clear filters</button>}
    </>
  ),
}));
vi.mock('./CreateTaskDialog', () => ({
  CreateTaskDialog: ({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) => (open ? (
    <div role="dialog" aria-label="Create task" data-testid="create-task-open">
      <button onClick={() => onOpenChange(false)}>Close create</button>
    </div>
  ) : null),
}));
vi.mock('./TaskDetailDrawer', () => ({
  TaskDetailDrawer: ({ task, boardRows, onClose, onUpdate, onExecute }: {
    boardRows?: KanbanTask[];
    task: KanbanTask | null;
    onClose: () => void;
    onUpdate: (id: string, payload: { version: number }) => Promise<KanbanTask>;
    onExecute?: (id: string) => Promise<KanbanTask>;
  }) => (task ? (
    <div>
      <div data-snapshot={boardRows ? 'ready' : 'pending'}>drawer: {task.title}</div>
      <div>status: {task.status}</div>
      <div>version: {task.version}</div>
      <button onClick={() => { void onExecute?.(task.id); }}>Execute</button>
      <button onClick={() => { void onUpdate(task.id, { version: task.version }); }}>Save</button>
      <button onClick={onClose}>Close</button>
    </div>
  ) : null),
}));

import { KanbanPanel } from './KanbanPanel';

function makeTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id: 'task-1',
    title: 'Task on the board',
    status: 'todo',
    priority: 'normal',
    createdBy: 'operator',
    createdAt: 1,
    updatedAt: 1,
    version: 1,
    labels: [],
    columnOrder: 0,
    feedback: [],
    ...overrides,
  } as KanbanTask;
}

const farTask = makeTask({ id: 'task-301', title: 'Task beyond the first page', status: 'review' });

beforeEach(() => {
  board.tasks = [];
  board.loading = false;
  board.filters = { q: '', priority: [], assignee: '', labels: [] };
  vi.clearAllMocks();
});

describe('KanbanPanel filters', () => {
  it('tells the board no filter is active until a search or priority is set', () => {
    render(<KanbanPanel />);
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
  });

  it('lets the board clear the search and the priority filter', async () => {
    const user = userEvent.setup();
    board.filters = { q: 'invoice', priority: ['high'], assignee: '', labels: [] };
    render(<KanbanPanel />);

    await user.click(screen.getByRole('button', { name: 'Clear filters' }));

    expect(board.setFilters).toHaveBeenCalledWith({ q: '', priority: [], assignee: '', labels: [] });
  });
});

describe('KanbanPanel initial task', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(farTask), { status: 200 })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches a task that is not on the loaded page and opens its drawer', async () => {
    const consumed = vi.fn();
    render(<KanbanPanel initialTaskId="task-301" onInitialTaskConsumed={consumed} />);
    expect(await screen.findByText('drawer: Task beyond the first page')).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith('/api/kanban/tasks/task-301', expect.objectContaining({ signal: expect.anything() }));
    await waitFor(() => expect(consumed).toHaveBeenCalledTimes(1));
  });

  it('opens the full detail from a summary and ignores an older request arriving after a switch', async () => {
    const user = userEvent.setup();
    let resolve!: (res: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>(done => { resolve = done; }));
    board.tasks = [makeTask({ summary: true, description: undefined }), makeTask({ id: 'two', title: 'Second' })];
    render(<KanbanPanel />);
    await user.click(screen.getByText('open task-1'));
    expect(screen.queryByText(/^drawer:/)).toBeNull();
    await user.click(screen.getByText('open two'));
    await act(async () => resolve(new Response(JSON.stringify(makeTask()))));
    expect(screen.getByText('drawer: Second')).toBeInTheDocument();
  });

  it.each([1, 4])('loads the replacement of an open version %i task even when its version restarts', async version => {
    board.tasks = [makeTask({ creationId: 'old', version })];
    const view = render(<KanbanPanel />);
    await userEvent.setup().click(screen.getByText('open task-1'));
    expect(screen.getByText('drawer: Task on the board')).toBeInTheDocument();
    const replacement = makeTask({ creationId: 'new', version: 1, title: 'Replacement' });
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(replacement)));
    board.tasks = [{ ...replacement, summary: true }];
    view.rerender(<KanbanPanel />);
    expect(await screen.findByText('drawer: Replacement')).toBeInTheDocument();
    expect(screen.getByText('version: 1')).toBeInTheDocument();
  });

  it('shows what an action returns for a task beyond the loaded page', async () => {
    const user = userEvent.setup();
    const farTodo = makeTask({ id: 'task-301', title: 'Task beyond the first page', status: 'todo' });
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(farTodo), { status: 200 }));
    board.executeTask.mockResolvedValue({ ...farTodo, status: 'in-progress', version: 2 });
    render(<KanbanPanel initialTaskId="task-301" />);
    expect(await screen.findByText('status: todo')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Execute' }));

    expect(await screen.findByText('status: in-progress')).toBeTruthy();
    expect(board.executeTask).toHaveBeenCalledWith('task-301');
  });
});

describe('KanbanPanel open task', () => {
  it.each(['close', 'switch'])('a late save cannot replace the selection after %s', async mode => {
    const user = userEvent.setup();
    board.tasks = [makeTask(), makeTask({ id: 'two', title: 'Second' })];
    let finish!: (task: KanbanTask) => void;
    board.updateTask.mockImplementationOnce(() => new Promise<KanbanTask>(resolve => { finish = resolve; }));
    render(<KanbanPanel />);
    await user.click(screen.getByText('open task-1'));
    await user.click(screen.getByText('Save'));
    await user.click(screen.getByText(mode === 'close' ? 'Close' : 'open two'));
    await act(async () => finish(makeTask({ version: 2, title: 'Saved' })));
    expect(screen.queryByText(/^drawer:/)?.textContent).toEqual(mode === 'close' ? undefined : 'drawer: Second');
  });

  it('withholds the prerequisite snapshot until an unfiltered reload completes', async () => {
    board.tasks = [makeTask()];
    const view = render(<KanbanPanel />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'open task-1' }));
    expect(screen.getByText(/^drawer:/)).toHaveAttribute('data-snapshot', 'ready');
    board.loading = true;
    board.tasks = [];
    view.rerender(<KanbanPanel />);
    expect(screen.getByText(/^drawer:/)).toHaveAttribute('data-snapshot', 'pending');
  });

  it('follows the board when the open task changes (an action, its run, another device)', async () => {
    const user = userEvent.setup();
    board.tasks = [makeTask()];
    const { rerender } = render(<KanbanPanel />);
    await user.click(screen.getByRole('button', { name: 'open task-1' }));
    expect(screen.getByText('status: todo')).toBeTruthy();

    board.tasks = [makeTask({ status: 'review', version: 3, result: 'Done' })];
    rerender(<KanbanPanel />);

    expect(screen.getByText('status: review')).toBeTruthy();
  });

  it('shows the task Execute returns before the board catches up', async () => {
    const user = userEvent.setup();
    board.tasks = [makeTask()];
    board.executeTask.mockResolvedValue(makeTask({ status: 'in-progress', version: 2 }));
    render(<KanbanPanel />);
    await user.click(screen.getByRole('button', { name: 'open task-1' }));

    await user.click(screen.getByRole('button', { name: 'Execute' }));

    expect(await screen.findByText('status: in-progress')).toBeTruthy();
  });

  it('stays closed when the drawer closes while an action is in flight', async () => {
    const user = userEvent.setup();
    board.tasks = [makeTask()];
    let finish: (task: KanbanTask) => void = () => {};
    board.executeTask.mockImplementation(() => new Promise<KanbanTask>((resolve) => { finish = resolve; }));
    render(<KanbanPanel />);
    await user.click(screen.getByRole('button', { name: 'open task-1' }));

    await user.click(screen.getByRole('button', { name: 'Execute' }));
    await user.click(screen.getByRole('button', { name: 'Close' }));
    finish(makeTask({ status: 'in-progress', version: 2 }));

    await waitFor(() => expect(board.executeTask).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText(/^drawer:/)).toBeNull();
  });

  it('keeps the newest copy it saw when the task leaves the loaded results', async () => {
    const user = userEvent.setup();
    board.tasks = [makeTask()];
    const { rerender } = render(<KanbanPanel />);
    await user.click(screen.getByRole('button', { name: 'open task-1' }));

    board.tasks = [makeTask({ status: 'review', version: 2 })];
    rerender(<KanbanPanel />);
    board.tasks = [];
    rerender(<KanbanPanel />);

    expect(screen.getByText('status: review')).toBeTruthy();
    expect(screen.getByText('version: 2')).toBeTruthy();
  });

  it('ignores a late action result older than a save made meanwhile', async () => {
    const user = userEvent.setup();
    board.tasks = [makeTask()];
    let finish: (task: KanbanTask) => void = () => {};
    board.executeTask.mockImplementation(() => new Promise<KanbanTask>((resolve) => { finish = resolve; }));
    board.updateTask.mockResolvedValue(makeTask({ title: 'Saved title', status: 'in-progress', version: 3 }));
    render(<KanbanPanel />);
    await user.click(screen.getByRole('button', { name: 'open task-1' }));
    board.tasks = [];

    await user.click(screen.getByRole('button', { name: 'Execute' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('version: 3')).toBeTruthy();
    finish(makeTask({ status: 'in-progress', version: 2 }));
    await new Promise((r) => setTimeout(r, 0));

    expect(screen.getByText('drawer: Saved title')).toBeTruthy();
    expect(screen.getByText('version: 3')).toBeTruthy();
  });

  it('opens CreateTaskDialog when nerve:open-create-task is dispatched on window', async () => {
    render(<KanbanPanel />);
    expect(screen.queryByTestId('create-task-open')).toBeNull();

    window.dispatchEvent(new Event('nerve:open-create-task'));
    await waitFor(() => {
      expect(screen.getByTestId('create-task-open')).toBeTruthy();
    });
  });
});

describe('KanbanPanel create request', () => {
  it('opens the create dialog for a request already pending when it mounts, once per request', async () => {
    const user = userEvent.setup();
    const consumed = vi.fn();
    const { rerender } = render(<KanbanPanel createTaskRequest={11} onCreateTaskRequestConsumed={consumed} />);

    expect(screen.getByRole('dialog', { name: 'Create task' })).toBeInTheDocument();
    expect(consumed).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Close create' }));
    expect(screen.queryByRole('dialog', { name: 'Create task' })).toBeNull();

    // The same request does not reopen it; the app clears it, and a new request opens it again.
    rerender(<KanbanPanel createTaskRequest={11} onCreateTaskRequestConsumed={consumed} />);
    expect(screen.queryByRole('dialog', { name: 'Create task' })).toBeNull();
    rerender(<KanbanPanel createTaskRequest={null} onCreateTaskRequestConsumed={consumed} />);
    rerender(<KanbanPanel createTaskRequest={12} onCreateTaskRequestConsumed={consumed} />);
    expect(screen.getByRole('dialog', { name: 'Create task' })).toBeInTheDocument();
    expect(consumed).toHaveBeenCalledTimes(2);
  });

  it('keeps the create dialog closed without a request', () => {
    render(<KanbanPanel />);
    expect(screen.queryByRole('dialog', { name: 'Create task' })).toBeNull();
  });
});
