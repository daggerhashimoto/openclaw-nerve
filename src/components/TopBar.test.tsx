import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TopBar } from './TopBar';

vi.mock('./NerveLogo', () => ({
  default: ({ static: still }: { static?: boolean }) => <div data-testid="nerve-logo" data-still={String(Boolean(still))} />,
}));

const baseProps: React.ComponentProps<typeof TopBar> = {
  onSettings: vi.fn(),
  tokenData: null,
  viewMode: 'chat',
  onViewModeChange: vi.fn(),
};

function renderTopBar(props: Partial<React.ComponentProps<typeof TopBar>> = {}) {
  return render(<TopBar {...baseProps} {...props} />);
}

describe('TopBar', () => {
  const busy = { total: 5, running: 3, waiting: 3, failed: 1 };

  it('counts what waits, failed and works, each with its lamp and its words', () => {
    renderTopBar({ fleet: busy });
    const counts = within(screen.getByRole('group', { name: 'All agents' })).getAllByRole('button');
    expect(counts.map((count) => count.getAttribute('aria-label'))).toEqual(['3 waiting on you', '1 failed', '3 working']);
    expect(counts.map((count) => count.textContent)).toEqual(['3 waiting on you', '1 failed', '3 working']);
    expect(counts.map((count) => count.querySelector('.lamp')?.getAttribute('data-state'))).toEqual(['operator', 'error', 'live']);
  });

  it('says that nothing waits, with a dark lamp, and leaves the other two out at zero', () => {
    renderTopBar({ fleet: { total: 5, running: 0, waiting: 0, failed: 0 } });
    const [waiting, ...others] = within(screen.getByRole('group', { name: 'All agents' })).getAllByRole('button');
    expect(waiting).toHaveAccessibleName('Nothing waiting on you');
    expect(waiting.querySelector('.lamp')).toHaveAttribute('data-state', 'off');
    expect(others).toHaveLength(0);
  });

  it('counts nothing before there is a count', () => {
    renderTopBar();
    expect(screen.queryByRole('group', { name: 'All agents' })).not.toBeInTheDocument();
  });

  it('leads from each count to what it counts', () => {
    const onViewModeChange = vi.fn();
    const onShowOnly = vi.fn();
    renderTopBar({ fleet: busy, only: 'failed', onViewModeChange, onShowOnly });
    fireEvent.click(screen.getByRole('button', { name: '3 waiting on you' }));
    expect(onViewModeChange).toHaveBeenCalledWith('attention');
    fireEvent.click(screen.getByRole('button', { name: '1 failed' }));
    fireEvent.click(screen.getByRole('button', { name: '3 working' }));
    expect(onShowOnly.mock.calls).toEqual([['failed'], ['working']]);
    expect(screen.getByRole('button', { name: '1 failed' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '3 working' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('opens the list of agents from a count on a compact layout, where it has no column', () => {
    renderTopBar({ fleet: busy, onShowOnly: vi.fn(), mobilePanelButtonsVisible: true, sessionsPanel: <p>The agents</p> });
    fireEvent.click(screen.getByRole('button', { name: '1 failed' }));
    expect(screen.getByText('The agents')).toBeInTheDocument();
  });

  it('fires the mark only while agents work, and opens the Desk from it', () => {
    const onViewModeChange = vi.fn();
    const { unmount } = renderTopBar({ fleet: busy, onViewModeChange });
    expect(screen.getByTestId('nerve-logo')).toHaveAttribute('data-still', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Nerve, open the Desk' }));
    expect(onViewModeChange).toHaveBeenCalledWith('attention');
    unmount();
    renderTopBar({ fleet: { ...busy, running: 0 } });
    expect(screen.getByTestId('nerve-logo')).toHaveAttribute('data-still', 'true');
  });

  it('marks the open view with the diamond, and no other', () => {
    renderTopBar({ viewMode: 'kanban' });
    const open = screen.getByRole('button', { name: 'Switch to tasks view' });
    expect(open).toHaveAttribute('aria-current', 'page');
    expect(open.querySelector('.view-mark')).not.toBeNull();
    expect(document.querySelectorAll('.view-mark')).toHaveLength(1);
  });

  it('offers the way back to where the chat was opened from', () => {
    const onClick = vi.fn();
    renderTopBar({ back: { label: 'Back to task', onClick } });
    fireEvent.click(screen.getByRole('button', { name: 'Back to task' }));
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('shows the tasks view toggle by default', () => {
    renderTopBar();

    expect(screen.getByRole('button', { name: /switch to tasks view/i })).toBeInTheDocument();
  });

  it('hides the tasks view toggle when kanban visibility is disabled', () => {
    renderTopBar({ showKanbanView: false });

    expect(screen.queryByRole('button', { name: /switch to tasks view/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /switch to chat view/i })).toBeInTheDocument();
  });

  it('TopBar renders Attention first and marks it pressed', () => {
    const onViewModeChange = vi.fn();
    renderTopBar({ viewMode: 'attention', onViewModeChange });

    const chips = screen.getAllByRole('button', { name: /^switch to .* view$/i });
    expect(chips.map((chip) => chip.textContent)).toEqual(['Desk', 'Chat', 'Tasks']);
    expect(chips[0]).toHaveAttribute('aria-pressed', 'true');
    expect(chips[0]).toHaveAttribute('data-active', 'true');
    expect(chips[1]).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(chips[0]);
    expect(onViewModeChange).toHaveBeenCalledWith('attention');
  });

  it('keeps the Attention chip when kanban visibility is disabled', () => {
    renderTopBar({ showKanbanView: false });

    expect(screen.getByRole('button', { name: /switch to desk view/i })).toBeInTheDocument();
  });

  it('does not render a top-bar Commands trigger', () => {
    renderTopBar();

    expect(screen.queryByRole('button', { name: /open command palette/i })).not.toBeInTheDocument();
  });

  it('closes an open panel on Escape and marks the key used, unless something inside it used it first', () => {
    const props = {
      mobilePanelButtonsVisible: true,
      workspacePanel: <input data-testid="workspace-field" onKeyDown={(e) => { if (e.key === 'Escape') e.preventDefault(); }} />,
    };
    renderTopBar(props);
    const launcher = screen.getByRole('button', { name: /toggle workspace panel/i });
    fireEvent.click(launcher);
    expect(launcher).toHaveAttribute('aria-expanded', 'true');

    // A field or menu in the panel that closes on Escape keeps the panel open.
    fireEvent.keyDown(screen.getByTestId('workspace-field'), { key: 'Escape' });
    expect(launcher).toHaveAttribute('aria-expanded', 'true');

    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(escape);
    });
    expect(launcher).toHaveAttribute('aria-expanded', 'false');
    expect(escape.defaultPrevented).toBe(true);
  });

  describe('Escape with a dialog opened over the panel', () => {
    const removers: Array<() => void> = [];
    afterEach(() => {
      while (removers.length) removers.pop()?.();
    });

    /** Settings' own Escape: a document listener added when it opens, after the bar's, that marks the key used. */
    function openDialogOverPanel(onClose: () => void) {
      const dialog = document.createElement('div');
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      document.body.appendChild(dialog);
      const handleKey = (e: KeyboardEvent) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        onClose();
      };
      document.addEventListener('keydown', handleKey);
      const remove = () => {
        document.removeEventListener('keydown', handleKey);
        dialog.remove();
      };
      removers.push(remove);
      return remove;
    }

    function pressEscape() {
      const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      act(() => {
        document.body.dispatchEvent(escape);
      });
      return escape;
    }

    function renderOpenPanel() {
      renderTopBar({ mobilePanelButtonsVisible: true, workspacePanel: <div /> });
      const launcher = screen.getByRole('button', { name: /toggle workspace panel/i });
      fireEvent.click(launcher);
      expect(launcher).toHaveAttribute('aria-expanded', 'true');
      return launcher;
    }

    it('closes the dialog first and leaves the panel behind it open, then closes the panel on the next press', () => {
      const launcher = renderOpenPanel();
      const onClose = vi.fn();
      const removeDialog = openDialogOverPanel(onClose);

      const first = pressEscape();
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(first.defaultPrevented).toBe(true);
      expect(launcher).toHaveAttribute('aria-expanded', 'true');

      removeDialog();
      const second = pressEscape();
      expect(launcher).toHaveAttribute('aria-expanded', 'false');
      expect(second.defaultPrevented).toBe(true);
    });

    it("leaves the key to the browser's own dialog, which the cron job form opens from inside the panel", () => {
      const launcher = renderOpenPanel();
      const dialog = document.createElement('dialog');
      dialog.setAttribute('open', '');
      document.body.appendChild(dialog);
      removers.push(() => dialog.remove());

      // Not marked used: the browser closes its dialog only then.
      expect(pressEscape().defaultPrevented).toBe(false);
      expect(launcher).toHaveAttribute('aria-expanded', 'true');

      dialog.remove();
      pressEscape();
      expect(launcher).toHaveAttribute('aria-expanded', 'false');
    });

    it('is not held by a closed task drawer, which stays mounted as a dialog that is not modal', () => {
      const launcher = renderOpenPanel();
      // The attributes TaskDetailDrawer carries while closed
      const closedDrawer = document.createElement('div');
      closedDrawer.setAttribute('role', 'dialog');
      closedDrawer.setAttribute('aria-label', 'Task details');
      document.body.appendChild(closedDrawer);
      removers.push(() => closedDrawer.remove());

      pressEscape();

      expect(launcher).toHaveAttribute('aria-expanded', 'false');
    });

    it('keeps the panel open on Escape and mousedown when a modal alertdialog or portaled listbox is interacted with', () => {
      const launcher = renderOpenPanel();
      const alertDialog = document.createElement('div');
      alertDialog.setAttribute('role', 'alertdialog');
      alertDialog.setAttribute('aria-modal', 'true');
      const alertBtn = document.createElement('button');
      alertDialog.appendChild(alertBtn);
      document.body.appendChild(alertDialog);
      removers.push(() => alertDialog.remove());

      fireEvent.mouseDown(alertBtn);
      expect(launcher).toHaveAttribute('aria-expanded', 'true');

      pressEscape();
      expect(launcher).toHaveAttribute('aria-expanded', 'true');

      alertDialog.remove();

      const listbox = document.createElement('ul');
      listbox.setAttribute('role', 'listbox');
      const option = document.createElement('li');
      option.setAttribute('role', 'option');
      listbox.appendChild(option);
      document.body.appendChild(listbox);
      removers.push(() => listbox.remove());

      fireEvent.mouseDown(option);
      expect(launcher).toHaveAttribute('aria-expanded', 'true');
    });

    it('closes the panel on mousedown inside a nonmodal alertdialog such as the incoming call sheet', () => {
      const launcher = renderOpenPanel();
      const nonModalAlert = document.createElement('div');
      nonModalAlert.setAttribute('role', 'alertdialog');
      nonModalAlert.setAttribute('aria-modal', 'false');
      const declineBtn = document.createElement('button');
      nonModalAlert.appendChild(declineBtn);
      document.body.appendChild(nonModalAlert);
      removers.push(() => nonModalAlert.remove());

      fireEvent.mouseDown(declineBtn);
      expect(launcher).toHaveAttribute('aria-expanded', 'false');
    });
  });

  it.each(['sessions', 'workspace'] as const)('closes the %s dropdown once another room is opened from it', (panel) => {
    renderTopBar({
      mobilePanelButtonsVisible: true,
      [`${panel}Panel`]: (closePanel: () => void) => <button onClick={closePanel}>Pick room</button>,
    });
    const launcher = screen.getByRole('button', { name: `Toggle ${panel} panel` });
    fireEvent.click(launcher);
    expect(launcher).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Pick room' }));

    expect(launcher).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: 'Pick room' })).not.toBeInTheDocument();
  });

  it('leaves a Sessions panel given as plain content open when pressed inside', () => {
    renderTopBar({
      mobilePanelButtonsVisible: true,
      sessionsPanel: <button>Inside</button>,
    });
    const launcher = screen.getByRole('button', { name: /toggle sessions panel/i });
    fireEvent.click(launcher);

    fireEvent.mouseDown(screen.getByRole('button', { name: 'Inside' }));

    expect(launcher).toHaveAttribute('aria-expanded', 'true');
  });

  it('openPanelRequest opens the workspace panel at compact layout', () => {
    const props = { mobilePanelButtonsVisible: true, workspacePanel: <div data-testid="workspace-content" /> };
    const { rerender } = renderTopBar(props);
    const launcher = screen.getByRole('button', { name: /toggle workspace panel/i });
    expect(launcher).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('workspace-content')).not.toBeInTheDocument();

    rerender(
      <TopBar {...baseProps} {...props} openPanelRequest={{ panel: 'workspace', nonce: 1 }} />,
    );

    expect(launcher).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('workspace-content')).toBeInTheDocument();

    // The same nonce again is not a request; the launcher still closes the panel.
    rerender(
      <TopBar {...baseProps} {...props} openPanelRequest={{ panel: 'workspace', nonce: 1 }} />,
    );
    fireEvent.click(launcher);
    expect(launcher).toHaveAttribute('aria-expanded', 'false');

    // A new nonce opens it again, and an open panel stays open.
    rerender(
      <TopBar {...baseProps} {...props} openPanelRequest={{ panel: 'workspace', nonce: 2 }} />,
    );
    expect(launcher).toHaveAttribute('aria-expanded', 'true');
    rerender(
      <TopBar {...baseProps} {...props} openPanelRequest={{ panel: 'workspace', nonce: 3 }} />,
    );
    expect(launcher).toHaveAttribute('aria-expanded', 'true');
  });

  it('does not replay an openPanelRequest it already applied when the bar mounts afresh', () => {
    const props = {
      mobilePanelButtonsVisible: true,
      workspacePanel: <div data-testid="workspace-content" />,
      openPanelRequest: { panel: 'workspace' as const, nonce: 50 },
    };
    const first = renderTopBar(props);
    expect(screen.getByRole('button', { name: /toggle workspace panel/i })).toHaveAttribute('aria-expanded', 'true');
    first.unmount();

    // The compact top bar unmounts while hidden and mounts again with the request still set.
    renderTopBar(props);

    expect(screen.getByRole('button', { name: /toggle workspace panel/i })).toHaveAttribute('aria-expanded', 'false');
  });

  describe('on a phone, where what it opens is a page', () => {
    const views = () => within(screen.getByRole('navigation', { name: 'Views' })).getAllByRole('button');
    const current = () => views().filter((view) => view.getAttribute('aria-current') === 'page').map((view) => view.textContent);
    const bar = (more: Partial<ComponentProps<typeof TopBar>> = {}) => (
      <TopBar onSettings={() => {}} tokenData={null} viewMode="chat" onViewModeChange={() => {}} showKanbanView mobilePanelButtonsVisible sessionsPanel={<p>All agents</p>} workspacePanel={<p>What it remembers</p>} {...more} />
    );

    it('has no open view while a page stands in its place, and one page takes the place of another', async () => {
      render(bar({ asPages: true }));
      expect(current()).toEqual(['Chat']);
      fireEvent.click(screen.getByRole('button', { name: 'Toggle sessions panel' }));
      expect(await screen.findByText('All agents')).toBeInTheDocument();
      expect(document.getElementById('topbar-panel')).toHaveAttribute('data-page');
      expect(current()).toEqual([]);
      fireEvent.click(screen.getByRole('button', { name: 'Toggle workspace panel' }));
      expect(await screen.findByText('What it remembers')).toBeInTheDocument();
      expect(screen.queryByText('All agents')).toBeNull();
    });

    it('goes back with the view that was open, also without a pointer', async () => {
      const onViewModeChange = vi.fn();
      render(bar({ asPages: true, onViewModeChange }));
      fireEvent.click(screen.getByRole('button', { name: 'Toggle sessions panel' }));
      await screen.findByText('All agents');
      fireEvent.click(screen.getByRole('button', { name: 'Switch to chat view' }));
      expect(screen.queryByText('All agents')).toBeNull();
      expect(onViewModeChange).toHaveBeenCalledWith('chat');
      expect(current()).toEqual(['Chat']);
    });

    it('stays a window under the bar where there is room, with the view still marked', async () => {
      render(bar());
      fireEvent.click(screen.getByRole('button', { name: 'Toggle sessions panel' }));
      await screen.findByText('All agents');
      expect(document.getElementById('topbar-panel')).not.toHaveAttribute('data-page');
      expect(current()).toEqual(['Chat']);
    });
  });

  it('tells which panel shows, and when none does, so usage is read only while it is on screen', () => {
    const onPanelChange = vi.fn();
    renderTopBar({ onPanelChange });
    const usage = screen.getByRole('button', { name: /toggle usage panel/i });
    fireEvent.click(usage);
    expect(onPanelChange).toHaveBeenLastCalledWith('usage');
    fireEvent.click(usage);
    expect(onPanelChange).toHaveBeenLastCalledWith(null);
  });

  it('carries no spend figure on the usage button, since an API-price estimate says nothing about plan use', () => {
    const { unmount } = renderTopBar({
      tokenData: { totalCost: 3.5, subscriptionEstimate: 293.21, range: '7d', entries: [] },
      tokenRange: '7d',
    });
    const usage = screen.getByRole('button', { name: /toggle usage panel/i });
    expect(usage).not.toHaveTextContent('$');
    expect(usage).toHaveAttribute('title', 'Usage and plan limits');
    unmount();

    renderTopBar({ tokenData: { totalCost: 3.5, entries: [], error: 'Gateway connection not ready', stale: true } });
    expect(screen.getByRole('button', { name: /toggle usage panel/i })).not.toHaveTextContent('$');
  });

  it('has no view for Models, and marks Settings while changes to models wait there', () => {
    const bar = (unsavedModels: number) => <TopBar onSettings={() => {}} tokenData={null} viewMode="chat" onViewModeChange={() => {}} showKanbanView unsavedModels={unsavedModels} />;
    const { rerender } = render(bar(0));
    expect(within(screen.getByRole('navigation', { name: 'Views' })).getAllByRole('button').map((tab) => tab.textContent)).toEqual(['Desk', 'Chat', 'Tasks']);
    expect(screen.getByRole('button', { name: 'Open settings' })).toBeInTheDocument();
    rerender(bar(2));
    expect(screen.getByRole('button', { name: 'Open settings, models not saved' })).toHaveAttribute('data-unsaved');
  });
});
