import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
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
  it('lights the brand pane with the fleet and names the state', () => {
    renderTopBar({ activity: 'live' });
    expect(screen.getByRole('img', { name: /agents working/i })).toHaveAttribute('data-state', 'live');
  });

  it('turns the brand pane cantaloupe when work waits on the operator', () => {
    renderTopBar({ activity: 'operator' });
    expect(screen.getByRole('img', { name: /waiting on you/i })).toHaveAttribute('data-state', 'operator');
  });

  it('sets the fleet words in Cantaloupe whenever anything waits on the operator, the live tone only when nothing waits', () => {
    const { unmount } = renderTopBar({ fleet: { total: 3, running: 2, waiting: 1, failed: 0 } });
    expect(screen.getByTestId('fleet-words')).toHaveClass('text-operator-text');
    expect(screen.getByTestId('fleet-words')).not.toHaveClass('text-live-text');
    unmount();

    const working = renderTopBar({ fleet: { total: 3, running: 2, waiting: 0, failed: 0 } });
    expect(screen.getByTestId('fleet-words')).toHaveClass('text-live-text');
    working.unmount();

    renderTopBar({ fleet: { total: 3, running: 2, waiting: 1, failed: 1 } });
    expect(screen.getByTestId('fleet-words')).toHaveClass('text-destructive');
    // The board heading's order: failing, waiting on you, working.
    expect(screen.getByTestId('fleet-words')).toHaveTextContent('1 failing, 1 waiting on you, 2 working');
  });

  it('shows fleet-words when sessions are empty (total === 0) but failing or waiting items exist (F20)', () => {
    renderTopBar({
      activity: 'error',
      fleet: { total: 0, running: 0, waiting: 2, failed: 1 },
    });
    const words = screen.queryByTestId('fleet-words');
    expect(words).not.toBeNull();
    expect(words).toHaveTextContent('1 failing, 2 waiting on you');
    expect(words).toHaveClass('text-destructive');
  });

  it('keeps the brand pane dark and silent when the house is quiet', () => {
    const { container } = renderTopBar();
    const pane = container.querySelector('.nerve-brand-pane');
    expect(pane).toHaveAttribute('data-state', 'off');
    expect(pane).toHaveAttribute('aria-hidden', 'true');
  });

  it('fires the Nerve mark only while agents work', () => {
    const { unmount } = renderTopBar({ activity: 'live' });
    expect(screen.getByTestId('nerve-logo')).toHaveAttribute('data-still', 'false');
    unmount();

    for (const activity of ['off', 'operator', 'error'] as const) {
      const view = renderTopBar({ activity });
      expect(screen.getByTestId('nerve-logo')).toHaveAttribute('data-still', 'true');
      view.unmount();
    }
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

  it("keeps compact launchers and Usage shrink-0 and icon-only below lg so 768px-899px never collides (D-14 / UX-45)", () => {
    renderTopBar({
      mobilePanelButtonsVisible: true,
      sessionsPanel: <div />,
      workspacePanel: <div />,
      tokenData: { totalCost: 3.5, range: "30d", entries: [] },
      fleet: { total: 5, running: 5, waiting: 6, failed: 2 },
    });

    const sessionsBtn = screen.getByRole("button", { name: /toggle sessions panel/i });
    const workspaceBtn = screen.getByRole("button", { name: /toggle workspace panel/i });
    const usageBtn = screen.getByRole("button", { name: /toggle usage panel/i });
    const settingsBtn = screen.getByRole("button", { name: /open settings/i });

    for (const btn of [sessionsBtn, workspaceBtn, usageBtn, settingsBtn]) {
      expect(btn.className).toContain("shrink-0");
    }

    // Labels must stay hidden below lg (1024px) so Sessions/Workspace/Usage never collide with fleet-words at 768px-899px
    const sessionsLabel = sessionsBtn.querySelector("span");
    if (sessionsLabel) expect(sessionsLabel.className).not.toContain("sm:inline");
    const workspaceLabel = workspaceBtn.querySelector("span");
    if (workspaceLabel) expect(workspaceLabel.className).not.toContain("sm:inline");
    const usageLabel = [...usageBtn.querySelectorAll("span")].find((el) => el.textContent === "Usage");
    expect(usageLabel).toBeTruthy();
    expect(usageLabel!.className).not.toContain("sm:inline");
    expect(usageLabel!.className).toContain("lg:inline");
  });

  it('offers the Models view when asked to, and marks changes that wait there while another view is open', () => {
    const onViewModeChange = vi.fn();
    const { unmount } = render(<TopBar onSettings={() => {}} tokenData={null} viewMode="chat" onViewModeChange={onViewModeChange} />);
    expect(screen.queryByRole('button', { name: 'Switch to models view' })).not.toBeInTheDocument();
    unmount();

    const bar = (viewMode: 'chat' | 'models', unsavedModels: number) => (
      <TopBar onSettings={() => {}} tokenData={null} viewMode={viewMode} onViewModeChange={onViewModeChange} showModelsView unsavedModels={unsavedModels} />
    );
    const { rerender } = render(bar('chat', 0));
    fireEvent.click(screen.getByRole('button', { name: 'Switch to models view' }));
    expect(onViewModeChange).toHaveBeenCalledWith('models');
    rerender(bar('chat', 2));
    expect(screen.getByRole('button', { name: 'Switch to models view, changes not saved' })).toBeInTheDocument();
    rerender(bar('models', 2));
    expect(screen.getByRole('button', { name: 'Switch to models view' })).toBeInTheDocument();
  });
});
