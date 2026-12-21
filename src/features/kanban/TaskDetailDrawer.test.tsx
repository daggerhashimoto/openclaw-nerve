import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskDetailDrawer } from './TaskDetailDrawer';
import type { KanbanTask } from './types';

const mockUseSessionContext = vi.fn();

vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => mockUseSessionContext(),
}));

vi.mock('@/features/markdown/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => (
    <div data-testid="md">{content}</div>
  ),
}));

function makeTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id: 'task-1',
    title: 'Existing task',
    description: 'Hello',
    status: 'todo',
    priority: 'normal',
    createdBy: 'operator',
    createdAt: 1,
    updatedAt: 2,
    version: 3,
    assignee: 'agent:designer',
    labels: ['frontend'],
    columnOrder: 0,
    feedback: [],
    ...overrides,
  };
}

function renderDrawer(task: KanbanTask | null, onUpdate = vi.fn(async () => task as KanbanTask)) {
  const onDelete = vi.fn(async () => {});
  const onClose = vi.fn();
  render(
    <TaskDetailDrawer
      task={task}
      onClose={onClose}
      onUpdate={onUpdate}
      onDelete={onDelete}
    />,
  );
  return { onUpdate, onDelete, onClose };
}

describe('TaskDetailDrawer', () => {
  it('replays only this tab’s prerequisite edits after a conflict and pins the selected identity', async () => {
    const user = userEvent.setup();
    const task = makeTask({ creationId: 'original', prerequisiteIds: ['remove', 'obsolete'] });
    const next = makeTask({ id: 'next', title: 'New link', creationId: 'picked' });
    const other = makeTask({ id: 'other', title: 'Other tab' });
    const latest = { ...task, version: 4, prerequisiteIds: ['remove', 'other'] };
    const onUpdate = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('version_conflict'), { latest }))
      .mockResolvedValueOnce({ ...latest, version: 5, prerequisiteIds: ['other', 'next'] });
    render(<TaskDetailDrawer night task={task} onClose={vi.fn()} onUpdate={onUpdate}
      onDelete={vi.fn()} onRelatedTask={vi.fn()} boardRows={[task, next, other]} />);
    await user.click(await screen.findByRole('button', { name: 'Remove prerequisite remove' }));
    await user.click(screen.getByRole('button', { name: 'Add prerequisite' }));
    await user.click(screen.getByRole('button', { name: /New link/ }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Other tab')).toBeVisible();
    expect(screen.queryByText('obsolete')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onUpdate).toHaveBeenLastCalledWith(task.id, expect.objectContaining({
      version: 4, creationId: 'original', prerequisiteIds: ['other', 'next'],
      prerequisiteCreations: [{ id: 'next', creationId: 'picked' }],
    }));
  });

  it('links in either direction, shows missing records and saves edits without triggering a run', async () => {
    const user = userEvent.setup();
    const task = makeTask({ prerequisiteIds: ['old', 'first'] });
    const first = makeTask({ id: 'first', title: 'Read report', status: 'done' });
    const last = makeTask({ id: 'last', title: 'Publish', status: 'pending-gate', prerequisiteIds: [task.id] });
    const another = makeTask({ id: 'another', title: 'Check report' });
    const onRelatedTask = vi.fn();
    const onExecute = vi.fn();
    const onUpdate = vi.fn(async () => ({ ...task, version: 4, prerequisiteIds: ['first', 'another'] }));
    render(<TaskDetailDrawer night task={task} onClose={vi.fn()} onUpdate={onUpdate}
      columns={[{ key: 'pending-gate', title: 'Editorial check', visible: true }]}
      onDelete={vi.fn()} onExecute={onExecute} onRelatedTask={onRelatedTask} boardRows={[first, task, last, another]} />);
    expect(await screen.findByText('Missing')).toBeVisible();
    await user.click(screen.getByRole('button', { name: /Read report.*Done/i }));
    expect(screen.getByText('Waiting on · 1')).toBeVisible();
    await user.click(screen.getByRole('button', { name: /Publish.*Editorial check/i }));
    expect(onRelatedTask.mock.calls).toEqual([[first], [last]]);
    await user.click(screen.getByRole('button', { name: 'Remove prerequisite old' }));
    await user.click(screen.getByRole('button', { name: 'Add prerequisite' }));
    await user.click(screen.getByRole('button', { name: /Check report/ }));
    expect(screen.getByRole('button', { name: /Read report.*Done/i })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Save', exact: true }));
    expect(onUpdate).toHaveBeenCalledWith(task.id, expect.objectContaining({ version: 3, prerequisiteIds: ['first', 'another'] }));
    expect(onExecute).not.toHaveBeenCalled();
  });

  it('puts the Night outcome first and opens the listed child without launching a task', async () => {
    const user = userEvent.setup();
    const onOpenRun = vi.fn();
    const onExecute = vi.fn();
    const task = makeTask({
      status: 'review', result: 'All checks passed',
      run: { startedAt: 1, status: 'done', sessionKey: 'kanban-root:example', childSessionKey: 'agent:designer:main' },
    });
    const props = { task, onOpenRun, onExecute, onUpdate: vi.fn(), onDelete: vi.fn(), onClose: vi.fn() };
    const view = render(<TaskDetailDrawer {...props} night />);
    const overview = screen.getByRole('region', { name: 'Task overview' });
    expect(overview).toHaveTextContent('All checks passed');
    expect(overview.compareDocumentPosition(screen.getByLabelText('Title')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /Open run chat/ }));
    expect(onOpenRun).toHaveBeenCalledWith('agent:designer:main');
    expect(onExecute).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText('Title'), ' draft');
    expect(screen.getByRole('button', { name: /Open run chat/ })).toBeDisabled();
    view.rerender(<TaskDetailDrawer {...props} />);
    expect(screen.queryByRole('region', { name: 'Task overview' })).toBeNull();
    expect(screen.getByText('All checks passed')).toBeVisible();
  });

  it('shows the error and a missing chat without making up a session', () => {
    const task = makeTask({ result: 'Partial output', run: { startedAt: 1, status: 'error', sessionKey: 'missing', error: 'Build failed' } });
    render(<TaskDetailDrawer night task={task} onOpenRun={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByRole('region', { name: 'Task overview' })).toHaveTextContent('Build failed');
    expect(screen.getByText('Run chat unavailable')).toBeVisible();
    expect(screen.getByRole('region', { name: 'Task overview' })).toHaveTextContent('Partial output');
    expect(screen.queryByRole('button', { name: /Open run chat/ })).toBeNull();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
    mockUseSessionContext.mockReturnValue({
      sessions: [
        { sessionKey: 'agent:designer:main', identityName: 'Designer' },
        { sessionKey: 'agent:reviewer:main', identityName: 'Reviewer' },
      ],
      agentName: 'Kim',
    });
  });

  it('shows the friendly current assignee label when the task assignee is active', () => {
    renderDrawer(makeTask({ assignee: 'agent:designer' }));

    expect(screen.getByRole('combobox', { name: 'Assignee' })).toHaveValue('Designer (designer)');
  });

  it('does not render the assignee combobox inside an extra input-styled shell', () => {
    renderDrawer(makeTask({ assignee: 'agent:designer' }));

    const combobox = screen.getByRole('combobox', { name: 'Assignee' });
    expect(combobox.parentElement).not.toHaveClass('cockpit-input');
  });

  it('shows a disabled stale-current option when the current assignee is no longer active', async () => {
    const user = userEvent.setup();
    renderDrawer(makeTask({ assignee: 'agent:ghost-reviewer' }));

    await user.click(screen.getByRole('combobox', { name: 'Assignee' }));

    const staleOption = await screen.findByRole('option', { name: /ghost reviewer.*inactive/i });
    expect(staleOption).toHaveAttribute('aria-disabled', 'true');
  });

  it('saves assignee as null when Unassigned is selected', async () => {
    const user = userEvent.setup();
    const onUpdate = vi.fn(async () => makeTask({ assignee: undefined }));
    renderDrawer(makeTask({ assignee: 'agent:designer' }), onUpdate);

    await user.click(screen.getByRole('combobox', { name: 'Assignee' }));
    await user.click(await screen.findByRole('option', { name: 'Unassigned' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(onUpdate).toHaveBeenCalledWith('task-1', expect.objectContaining({ assignee: null }));
    });
  });

  it('replaces a stale assignee with an active canonical value on save', async () => {
    const user = userEvent.setup();
    const onUpdate = vi.fn(async () => makeTask({ assignee: 'agent:reviewer' }));
    renderDrawer(makeTask({ assignee: 'agent:ghost-reviewer' }), onUpdate);

    await user.click(screen.getByRole('combobox', { name: 'Assignee' }));
    await user.click(await screen.findByRole('option', { name: 'Reviewer (reviewer)' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(onUpdate).toHaveBeenCalledWith('task-1', expect.objectContaining({ assignee: 'agent:reviewer' }));
    });
  });

  it('is a modal dialog only while a task is open', () => {
    const { container, rerender } = render(
      <TaskDetailDrawer task={null} onClose={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()} />,
    );
    // Closed, it is hidden from assistive tech and interaction, and does not protrude into the viewport
    expect(screen.queryByRole('dialog', { name: 'Task details' })).not.toBeInTheDocument();
    const closedDrawer = container.querySelector('[role="dialog"]');
    expect(closedDrawer).toHaveAttribute('aria-hidden', 'true');
    expect(closedDrawer).not.toHaveAttribute('aria-modal');
    expect(closedDrawer).toHaveClass('invisible', 'pointer-events-none');

    rerender(
      <TaskDetailDrawer task={makeTask()} onClose={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()} />,
    );
    const openDrawer = screen.getByRole('dialog', { name: 'Task details' });
    expect(openDrawer).toHaveAttribute('aria-modal', 'true');
    expect(openDrawer).not.toHaveAttribute('aria-hidden');
    expect(openDrawer).toHaveClass('visible');
  });

  describe('Escape', () => {
    it('closes the Assignee list and leaves the drawer open, then closes the drawer', async () => {
      const user = userEvent.setup();
      const { onClose } = renderDrawer(makeTask());

      await user.click(screen.getByRole('combobox', { name: 'Assignee' }));
      expect(await screen.findByRole('listbox')).toBeInTheDocument();

      await user.keyboard('{Escape}');
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();

      await user.keyboard('{Escape}');
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('cancels the rejection from the note field and leaves the drawer open', async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      render(
        <TaskDetailDrawer
          task={makeTask({ status: 'review' })}
          onClose={onClose}
          onUpdate={vi.fn(async () => makeTask())}
          onDelete={vi.fn(async () => {})}
          onReject={vi.fn(async () => makeTask())}
        />,
      );

      await user.click(screen.getByRole('button', { name: 'Reject' }));
      await user.type(screen.getByPlaceholderText('Why it is rejected (required)'), 'Wrong file');
      await user.keyboard('{Escape}');

      expect(screen.queryByPlaceholderText('Why it is rejected (required)')).not.toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
    });

    it('passes the reviewed task version when rejecting a task', async () => {
      const user = userEvent.setup();
      const onReject = vi.fn(async () => makeTask({ status: 'todo', version: 5 }));
      render(
        <TaskDetailDrawer
          task={makeTask({ status: 'review', version: 4 })}
          onClose={vi.fn()}
          onUpdate={vi.fn(async () => makeTask())}
          onDelete={vi.fn(async () => {})}
          onReject={onReject}
        />,
      );

      await user.click(screen.getByRole('button', { name: 'Reject' }));
      await user.type(screen.getByPlaceholderText('Why it is rejected (required)'), 'Needs tests');
      await user.click(screen.getByRole('button', { name: 'Reject' }));

      await waitFor(() => {
        expect(onReject).toHaveBeenCalledWith('task-1', 'Needs tests', 4);
      });
    });

    it('marks the Escape that closes it used, so the app does not also stop a reply', () => {
      const { onClose } = renderDrawer(makeTask());
      const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(event.defaultPrevented).toBe(true);
    });
  });

  describe('result field markdown', () => {
    it('forwards task.result verbatim into MarkdownRenderer', async () => {
      // MarkdownRenderer is mocked above; this asserts the raw string is the
      // content prop reaching the renderer. The renderer's own GFM transform
      // (## headings, tables, etc.) is covered by tests inside the markdown
      // package and is intentionally NOT re-verified here.
      const result = '## Heading\n\n| col | col |\n|--|--|\n| a | b |';
      renderDrawer(makeTask({ result }));

      const md = await screen.findByTestId('md');
      expect(md.textContent).toBe(result);
    });

    it('does not render the result block when task.result is empty', () => {
      renderDrawer(makeTask({ result: '' }));
      expect(screen.queryByText('Result')).not.toBeInTheDocument();
    });

    it('does not render the result block when task.result is missing', () => {
      renderDrawer(makeTask({ result: undefined }));
      expect(screen.queryByText('Result')).not.toBeInTheDocument();
    });

    it('does not render the result block for whitespace-only content', () => {
      renderDrawer(makeTask({ result: '   \n\t  ' }));
      expect(screen.queryByText('Result')).not.toBeInTheDocument();
    });
  });

  describe('description edit toggle', () => {
    it('defaults to editing mode with the textarea visible', async () => {
      renderDrawer(makeTask({ description: '## Hello\n\n- bullet' }));

      expect(screen.getByRole('textbox', { name: /description/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /toggle description edit mode/i })).toHaveAttribute('aria-pressed', 'true');
    });

    it('renders markdown preview when the toggle is pressed off', async () => {
      const user = userEvent.setup();
      renderDrawer(makeTask({ description: '## Hello\n\n- bullet' }));

      await user.click(screen.getByRole('button', { name: /toggle description edit mode/i }));

      expect(screen.queryByRole('textbox', { name: /description/i })).not.toBeInTheDocument();
      const md = await screen.findByTestId('md');
      expect(md.textContent).toBe('## Hello\n\n- bullet');
    });

    it('preview reflects edited content, not the task original', async () => {
      const user = userEvent.setup();
      renderDrawer(makeTask({ description: 'original copy' }));

      const textarea = screen.getByRole('textbox', { name: /description/i });
      await user.clear(textarea);
      await user.type(textarea, 'edited body before toggle');

      await user.click(screen.getByRole('button', { name: /toggle description edit mode/i }));

      const md = await screen.findByTestId('md');
      expect(md.textContent).toBe('edited body before toggle');
      expect(md.textContent).not.toContain('original copy');
    });

    it('preserves in-flight edits when toggling off and back on', async () => {
      const user = userEvent.setup();
      renderDrawer(makeTask({ description: 'original' }));

      const textarea = screen.getByRole('textbox', { name: /description/i });
      await user.clear(textarea);
      await user.type(textarea, 'edited copy');

      const toggle = screen.getByRole('button', { name: /toggle description edit mode/i });
      await user.click(toggle);
      await user.click(toggle);

      expect(screen.getByRole('textbox', { name: /description/i })).toHaveValue('edited copy');
    });

    it('resets to editing mode when a different task is loaded', async () => {
      const user = userEvent.setup();
      const { rerender } = render(
        <TaskDetailDrawer
          task={makeTask({ id: 'task-A', description: '# A' })}
          onClose={vi.fn()}
          onUpdate={vi.fn(async () => makeTask())}
          onDelete={vi.fn(async () => {})}
        />,
      );

      await user.click(screen.getByRole('button', { name: /toggle description edit mode/i }));
      expect(screen.getByRole('button', { name: /toggle description edit mode/i })).toHaveAttribute('aria-pressed', 'false');

      rerender(
        <TaskDetailDrawer
          task={makeTask({ id: 'task-B', description: '# B' })}
          onClose={vi.fn()}
          onUpdate={vi.fn(async () => makeTask())}
          onDelete={vi.fn(async () => {})}
        />,
      );

      expect(screen.getByRole('button', { name: /toggle description edit mode/i })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('textbox', { name: /description/i })).toBeInTheDocument();
    });

    it('keeps the preview when the open task refreshes with a new object', async () => {
      // The board polls, so the open task arrives as a fresh object every few seconds.
      // Only a different task resets the drawer.
      const user = userEvent.setup();
      const { rerender } = render(
        <TaskDetailDrawer
          task={makeTask({ id: 'task-A', description: '# A' })}
          onClose={vi.fn()}
          onUpdate={vi.fn(async () => makeTask())}
          onDelete={vi.fn(async () => {})}
        />,
      );

      await user.click(screen.getByRole('button', { name: /toggle description edit mode/i }));
      expect(screen.getByRole('button', { name: /toggle description edit mode/i })).toHaveAttribute('aria-pressed', 'false');

      rerender(
        <TaskDetailDrawer
          task={makeTask({ id: 'task-A', description: '# A', version: 4 })}
          onClose={vi.fn()}
          onUpdate={vi.fn(async () => makeTask())}
          onDelete={vi.fn(async () => {})}
        />,
      );

      expect(screen.getByRole('button', { name: /toggle description edit mode/i })).toHaveAttribute('aria-pressed', 'false');
    });

    it('supports keyboard activation of the toggle', async () => {
      const user = userEvent.setup();
      renderDrawer(makeTask({ description: '# kb' }));

      const toggle = screen.getByRole('button', { name: /toggle description edit mode/i });
      toggle.focus();
      await user.keyboard('{Enter}');

      expect(toggle).toHaveAttribute('aria-pressed', 'false');
    });
  });

  describe('board columns', () => {
    const columns = [
      { key: 'backlog', title: 'Backlog', visible: true },
      { key: 'todo', title: 'To Do', visible: true },
      { key: 'blocked', title: 'Blocked on legal', visible: true },
      { key: 'done', title: 'Done', visible: true },
      { key: 'cancelled', title: 'Cancelled', visible: false },
    ];

    function renderWithColumns(task: KanbanTask) {
      const onUpdate = vi.fn<React.ComponentProps<typeof TaskDetailDrawer>['onUpdate']>(async () => task);
      render(
        <TaskDetailDrawer
          task={task}
          columns={columns}
          onClose={vi.fn()}
          onUpdate={onUpdate}
          onDelete={vi.fn(async () => {})}
        />,
      );
      return { onUpdate };
    }

    it('shows a task in a custom column under that column, named by its title', () => {
      renderWithColumns(makeTask({ status: 'blocked' }));

      expect(screen.getByRole('combobox', { name: 'Status' })).toHaveValue('blocked');
      expect(screen.getByRole('option', { name: 'Blocked on legal' })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: 'Cancelled' })).toBeInTheDocument();
      expect(screen.queryByRole('option', { name: 'Review' })).not.toBeInTheDocument();
      expect(screen.getByText('Blocked on legal', { selector: 'span' })).toBeInTheDocument();
    });

    it('saves an edit to a task in a custom column without moving it', async () => {
      const user = userEvent.setup();
      const { onUpdate } = renderWithColumns(makeTask({ status: 'blocked' }));

      await user.type(screen.getByRole('textbox', { name: 'Title' }), '!');
      await user.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
      expect(onUpdate.mock.calls[0][1]).not.toHaveProperty('status');
    });

    it('sends the status when the operator moves the task to another column', async () => {
      const user = userEvent.setup();
      const { onUpdate } = renderWithColumns(makeTask({ status: 'blocked' }));

      await user.selectOptions(screen.getByRole('combobox', { name: 'Status' }), 'done');
      await user.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() => {
        expect(onUpdate).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'done' }));
      });
    });

    it('shows a configured column title exactly as typed in the header and the status choices', () => {
      render(
        <TaskDetailDrawer
          task={makeTask({ status: 'waiting-for-github' })}
          columns={[
            { key: 'todo', title: 'To Do', visible: true },
            { key: 'waiting-for-github', title: 'Waiting for GitHub', visible: true },
          ]}
          onClose={vi.fn()}
          onUpdate={vi.fn(async () => makeTask())}
          onDelete={vi.fn(async () => {})}
        />,
      );

      expect(screen.getByText('Waiting for GitHub', { selector: 'span' })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: 'Waiting for GitHub' })).toBeInTheDocument();
      expect(screen.queryByText('Waiting for github', { selector: 'span' })).not.toBeInTheDocument();
      expect(screen.queryByRole('option', { name: 'Waiting for github' })).not.toBeInTheDocument();
      // The stock title of a built-in column still reads in sentence case
      expect(screen.getByRole('option', { name: 'To do' })).toBeInTheDocument();
    });

    it('names a task in a column the config does not list from its key, in sentence case', () => {
      renderWithColumns(makeTask({ status: 'archived-q3' }));

      expect(screen.getByRole('option', { name: 'Archived q3' })).toBeInTheDocument();
    });

    it('keeps the task in its own column when the board config does not list it', () => {
      renderWithColumns(makeTask({ status: 'archived-q3' }));

      expect(screen.getByRole('combobox', { name: 'Status' })).toHaveValue('archived-q3');
    });
  });

  describe('when the open task changes underneath', () => {
    it('keeps typing during Save dirty and only runs a version the operator has saved', async () => {
      const user = userEvent.setup();
      const original = makeTask();
      let finish!: (task: KanbanTask) => void;
      const onUpdate = vi.fn().mockImplementationOnce(() => new Promise<KanbanTask>(resolve => { finish = resolve; }))
        .mockResolvedValueOnce(makeTask({ version: 5, description: 'HelloAB' }));
      const onExecute = vi.fn(async () => original);
      const props = { onClose: vi.fn(), onUpdate, onDelete: vi.fn(), onExecute };
      const view = render(<TaskDetailDrawer task={original} {...props} />);
      const description = screen.getByRole('textbox', { name: 'Description' });
      const execute = screen.getByRole('button', { name: 'Execute' });
      const save = screen.getByRole('button', { name: 'Save' });
      await user.type(description, 'A');
      expect(execute).toBeDisabled();
      expect(screen.getByText('Save changes to run this task.')).toBeInTheDocument();
      await user.click(save);
      await user.type(description, 'B');
      await user.click(execute);
      const submitted = makeTask({ version: 4, description: 'HelloA' });
      view.rerender(<TaskDetailDrawer task={submitted} {...props} />);
      await act(async () => finish(submitted));
      expect(description).toHaveValue('HelloAB');
      expect(save).toBeEnabled();
      expect(execute).toBeDisabled();
      expect(onExecute).not.toHaveBeenCalled();
      await user.click(save);
      expect(onUpdate).toHaveBeenLastCalledWith(original.id, expect.objectContaining({ description: 'HelloAB', version: 4 }));
      view.rerender(<TaskDetailDrawer task={makeTask({ version: 5, description: 'HelloAB' })} {...props} />);
      await user.click(execute);
      expect(onExecute).toHaveBeenCalledWith(original.id, { version: 5, creationId: null });
    });

    it('does not close an edited replacement when deletion of the original finishes', async () => {
      const user = userEvent.setup();
      let finish!: () => void;
      const onDelete = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
      const props = { onClose: vi.fn(), onUpdate: vi.fn(), onDelete };
      const view = render(<TaskDetailDrawer task={makeTask({ creationId: 'old' })} {...props} />);
      await user.click(screen.getByRole('button', { name: 'Delete' }));
      await user.click(screen.getByRole('button', { name: 'Yes' }));
      expect(onDelete).toHaveBeenCalledOnce();
      view.rerender(<TaskDetailDrawer task={makeTask({ creationId: 'new', title: 'New' })} {...props} />);
      const title = screen.getByRole('textbox', { name: 'Title' });
      await user.type(title, ' edited');
      await act(async () => finish());
      expect(props.onClose).not.toHaveBeenCalled();
      expect(title).toHaveValue('New edited');
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    });

    it('ignores late errors and loading changes from a previous creation', async () => {
      const user = userEvent.setup();
      let failOld!: (error: Error) => void;
      let finishNew!: (task: KanbanTask) => void;
      const onExecute = vi.fn()
        .mockImplementationOnce(() => new Promise((_, reject) => { failOld = reject; }))
        .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
      const props = { onClose: vi.fn(), onUpdate: vi.fn(), onDelete: vi.fn(), onExecute };
      const view = render(<TaskDetailDrawer task={makeTask({ creationId: 'old' })} {...props} />);
      await user.click(screen.getByRole('button', { name: 'Execute' }));
      const replacement = makeTask({ creationId: 'new' });
      view.rerender(<TaskDetailDrawer task={replacement} {...props} />);
      const execute = screen.getByRole('button', { name: 'Execute' });
      await user.click(execute);
      expect(onExecute).toHaveBeenCalledTimes(2);
      await act(async () => failOld(new Error('Old execution refused')));
      expect(screen.queryByText('Old execution refused')).toBeNull();
      expect(execute).toBeDisabled();
      await act(async () => finishNew(replacement));
      expect(execute).toBeEnabled();
    });

    it('takes the new identity after replacement and keeps dirty edits off the next card', async () => {
      const user = userEvent.setup();
      const onExecute = vi.fn();
      const props = { onClose: vi.fn(), onUpdate: vi.fn(), onDelete: vi.fn(), onExecute };
      const card = (creationId: string, version: number) => makeTask({ creationId, version, status: 'todo', title: creationId });
      const view = render(<TaskDetailDrawer task={card('original', 4)} {...props} />);
      view.rerender(<TaskDetailDrawer task={card('replacement', 1)} {...props} />);
      const title = screen.getByRole('textbox', { name: 'Title' });
      expect(title).toHaveValue('replacement');
      await user.click(screen.getByRole('button', { name: 'Execute' }));
      expect(onExecute).toHaveBeenCalledWith('task-1', { version: 1, creationId: 'replacement' });
      await user.type(title, ' edited');
      view.rerender(<TaskDetailDrawer task={card('another', 1)} {...props} />);
      expect(title).toHaveValue('replacement edited');
      expect(screen.getByText(/Copy your edits/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Execute' })).toBeNull();
    });

    it('offers recovery of an unreadable result without executing the task again', async () => {
      const task = makeTask({ run: { sessionKey: 'kb-old', status: 'error', resultUnavailable: true, startedAt: 1 } });
      const onRetryResult = vi.fn(async () => task);
      const onExecute = vi.fn();
      render(<TaskDetailDrawer task={task} onClose={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()}
        onRetryResult={onRetryResult} onExecute={onExecute} />);
      await userEvent.setup().click(screen.getByRole('button', { name: 'Result unavailable · Retry' }));
      expect(onRetryResult).toHaveBeenCalledWith(task.id, task.version, 'kb-old');
      expect(screen.queryByRole('button', { name: 'Execute' })).toBeNull();
      expect(onExecute).not.toHaveBeenCalled();
    });

    function renderLive(task: KanbanTask, onUpdate = vi.fn(async () => task)) {
      const props = { onClose: vi.fn(), onUpdate, onDelete: vi.fn(async () => {}), onExecute: vi.fn(async () => task) };
      const view = render(<TaskDetailDrawer task={task} {...props} />);
      return { ...view, rerenderTask: (next: KanbanTask) => view.rerender(<TaskDetailDrawer task={next} {...props} />), onUpdate };
    }

    it('shows the new status, the run and the actions that fit it', () => {
      const { rerenderTask } = renderLive(makeTask({ status: 'todo' }));
      expect(screen.getByRole('button', { name: 'Execute' })).toBeInTheDocument();

      rerenderTask(makeTask({
        status: 'in-progress',
        version: 4,
        run: { sessionKey: 'kb-task-1', startedAt: 10, status: 'running' },
      }));

      expect(screen.queryByRole('button', { name: 'Execute' })).not.toBeInTheDocument();
      expect(screen.getByText('Agent run')).toBeInTheDocument();
      expect(screen.getByRole('combobox', { name: 'Status' })).toHaveValue('in-progress');
    });

    it('saves against the new version when the form was clean', async () => {
      const user = userEvent.setup();
      const { rerenderTask, onUpdate } = renderLive(makeTask({ version: 3 }));
      rerenderTask(makeTask({ status: 'in-progress', version: 4 }));

      await user.type(screen.getByRole('textbox', { name: 'Title' }), '!');
      await user.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() => {
        expect(onUpdate).toHaveBeenCalledWith('task-1', expect.objectContaining({ version: 4 }));
      });
    });

    it('keeps unsaved edits instead of overwriting them', async () => {
      const user = userEvent.setup();
      const { rerenderTask } = renderLive(makeTask({ title: 'Existing task' }));
      await user.type(screen.getByRole('textbox', { name: 'Title' }), ' edited');

      rerenderTask(makeTask({ title: 'Renamed elsewhere', version: 4 }));

      expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Existing task edited');
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    });

    it('keeps what the operator typed when Save meets a version conflict, and saves it on the next Save', async () => {
      const user = userEvent.setup();
      const running = makeTask({
        status: 'in-progress',
        version: 4,
        priority: 'normal',
        run: { sessionKey: 'kb-task-1', startedAt: 10, status: 'running' },
      });
      // The run finished meanwhile: the task went on to Review, and another device raised its priority
      const latest = makeTask({ status: 'review', version: 6, priority: 'high', result: 'Done' });
      const conflict = Object.assign(new Error('version_conflict'), { latest });
      const onUpdate = vi.fn()
        .mockRejectedValueOnce(conflict)
        .mockResolvedValueOnce(makeTask({ status: 'review', version: 7, description: 'Hello, with more detail' }));
      const { rerenderTask } = renderLive(running, onUpdate);

      await user.type(screen.getByRole('textbox', { name: 'Description' }), ', with more detail');
      rerenderTask(makeTask({ ...latest, version: 5, priority: 'normal' }));
      await user.click(screen.getByRole('button', { name: 'Save' }));

      expect(await screen.findByText(/This task changed while you were editing\. Your changes are still here\./)).toBeInTheDocument();
      expect(screen.getByRole('textbox', { name: 'Description' })).toHaveValue('Hello, with more detail');
      expect(screen.getByRole('combobox', { name: 'Status' })).toHaveValue('review');
      expect(screen.getByRole('combobox', { name: 'Priority' })).toHaveValue('high');
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();

      await user.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(2));
      const [, second] = onUpdate.mock.calls[1] as [string, Record<string, unknown>];
      expect(second).toMatchObject({ description: 'Hello, with more detail', priority: 'high', version: 6 });
      // The task stays in Review: the status it had when the form opened is not sent back
      expect(second.status).not.toBe('in-progress');
    });

    it('saves the next edit against the version the last save returned', async () => {
      const user = userEvent.setup();
      const onUpdate = vi.fn(async () => makeTask({ version: 4 }));
      renderLive(makeTask({ version: 3 }), onUpdate);
      const title = screen.getByRole('textbox', { name: 'Title' });

      await user.type(title, '!');
      await user.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
      await user.type(title, '?');
      await user.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(2));
      expect(onUpdate).toHaveBeenLastCalledWith('task-1', expect.objectContaining({ version: 4 }));
    });
  });
});
