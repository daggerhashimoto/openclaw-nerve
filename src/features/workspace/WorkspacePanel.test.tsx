import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CronJob } from './hooks/useCrons';
import { useChanges, usePanel, usePanelLoad } from './panel/panelContext';
import { PANEL_WORDS } from './panel/panelLoad';
import { PanelLead } from './panel/PanelParts';
import { publishSignals, resetSignals } from './panel/signals';
import { resetSidePanelState } from './sidePanelState';
import { WorkspacePanel } from './WorkspacePanel';

const configTabRenderLog: Array<{ agentId: string }> = [];
const CRONS = {
  jobs: [] as Partial<CronJob>[], loaded: true, loadError: null as string | null, unavailable: false, fetchJobs: vi.fn(),
};
const mockUseCrons = vi.fn<(options?: { active?: boolean }) => typeof CRONS>(() => CRONS);
const gateway = {
  connectionState: 'connected', lostAt: null as number | null, heardAt: () => null, retryNow: vi.fn(), reconnectAttempt: 0,
};
let kanbanVisible = true;
const mockUseSettings = vi.fn(() => ({ kanbanVisible }));

vi.mock('./tabs', () => ({
  CronsTab: () => {
    const { request } = usePanel();
    const load = usePanelLoad({ words: PANEL_WORDS.crons, known: true });
    return <div data-testid="crons-tab" data-focus-cron={request?.cronId ?? ''} data-focus-nonce={request?.nonce ?? ''}><PanelLead load={load} /><RunNow /></div>;
  },
  ConfigTab: ({ agentId, fileChanges }: { agentId: string; fileChanges?: Array<{ path: string }> }) => {
    configTabRenderLog.push({ agentId });
    return <div data-testid="config-tab" data-changed-path={fileChanges?.map((change) => change.path).join(',') ?? ''}>config:{agentId}</div>;
  },
}));

vi.mock('@/features/memory/MemoryTab', () => ({ MemoryTab: ({ agentId }: { agentId: string }) => <div data-testid="memory-tab">memory:{agentId}</div> }));

vi.mock('./hooks/useCrons', () => ({
  useCrons: (options?: { active?: boolean }) => mockUseCrons(options),
}));

vi.mock('@/contexts/GatewayContext', () => ({ useGateway: () => gateway }));

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => mockUseSettings(),
}));

vi.mock('@/features/kanban/TasksTab', () => ({
  TasksTab: () => (
    <div data-testid="kanban-tab" data-active={String(usePanel().active)}>
      <PanelLead load={usePanelLoad({ words: PANEL_WORDS.tasks, known: true })} />
    </div>
  ),
}));

const run = vi.fn();
function RunNow() {
  return <button type="button" {...useChanges()} onClick={run}>Run now</button>;
}

const openTab = () => screen.getByRole('tab', { selected: true }).textContent;
const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(`^${name}`) });
const props = { agents: <div data-testid="agents" />, workspaceAgentId: 'alpha' };

/** A tab was open when the page was left. */
function remember(name: string) {
  localStorage.setItem('nerve-workspace-tab', name);
  resetSidePanelState();
}

describe('WorkspacePanel', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    act(() => {
      resetSidePanelState();
      resetSignals();
    });
    run.mockClear();
    gateway.connectionState = 'connected';
    gateway.lostAt = null;
    configTabRenderLog.length = 0;
    mockUseCrons.mockReset();
    mockUseCrons.mockReturnValue(CRONS);
    kanbanVisible = true;
    mockUseSettings.mockClear();
  });

  it('waits for a workspace before mounting a remembered Config tab', () => {
    remember('config');
    const { rerender } = render(<WorkspacePanel {...props} workspaceAgentId="" />);
    expect(configTabRenderLog).toEqual([]);
    rerender(<WorkspacePanel {...props} workspaceAgentId="ops" />);
    expect(configTabRenderLog.every(({ agentId }) => agentId === 'ops') && configTabRenderLog.length > 0).toBe(true);
  });

  it('keeps the Config tab as it is when the chat of another agent opens, so nothing typed in it is lost', () => {
    remember('config');
    const { rerender } = render(<WorkspacePanel {...props} />);
    const before = screen.getByTestId('config-tab');
    rerender(<WorkspacePanel {...props} workspaceAgentId="bravo" />);
    expect(screen.getByTestId('config-tab')).toBe(before);
    expect(before).toHaveTextContent('config:bravo');
  });

  it('hands the recent file.changed events to the Config tab', () => {
    remember('config');

    const { rerender } = render(<WorkspacePanel {...props} />);
    expect(screen.getByTestId('config-tab')).toHaveAttribute('data-changed-path', '');

    rerender(<WorkspacePanel {...props} fileChanges={[
      { path: 'notes/today.md', agentId: 'alpha', sequence: 1 },
      { path: 'SOUL.md', agentId: 'alpha', sequence: 2 },
    ]} />);
    expect(screen.getByTestId('config-tab')).toHaveAttribute('data-changed-path', 'notes/today.md,SOUL.md');
  });

  it('falls back to Agents when the board is turned off but its tab is remembered', () => {
    remember('kanban');
    kanbanVisible = false;

    render(
      <WorkspacePanel {...props} />,
    );

    expect(openTab()).toBe('Agents');
    expect(screen.queryByRole('tab', { name: 'Tasks' })).toBeNull();
    expect(localStorage.getItem('nerve-workspace-tab')).toBe('agents');
  });

  it('opens the tab that is remembered, also by its old name', () => {
    remember('kanban');

    render(
      <WorkspacePanel {...props} />,
    );

    expect(openTab()).toBe('Tasks');
  });

  it('tells the Tasks tab to stop polling once another tab is showing', async () => {
    remember('kanban');

    render(<WorkspacePanel {...props} />);
    expect(await screen.findByTestId('kanban-tab')).toHaveAttribute('data-active', 'true');

    fireEvent.click(tab('Crons'));
    expect(screen.getByTestId('kanban-tab')).toHaveAttribute('data-active', 'false');
  });

  it('shows Agents to somebody who never opened a tab, and reads no crons until theirs is open', () => {
    render(<WorkspacePanel {...props} />);
    expect(openTab()).toBe('Agents');
    expect(screen.getByTestId('agents')).toBeInTheDocument();
    expect(mockUseCrons).toHaveBeenLastCalledWith({ active: false });
    fireEvent.click(tab('Crons'));
    expect(mockUseCrons).toHaveBeenLastCalledWith({ active: true });
    fireEvent.click(tab('Config'));
    expect(mockUseCrons).toHaveBeenLastCalledWith({ active: false });
    // Once opened it stays, out of sight
    expect(screen.getByTestId('crons-tab')).not.toBeVisible();
  });

  it('lights a tab while something is wrong or waits, and puts the lamp out by itself', () => {
    mockUseCrons.mockReturnValue({ ...CRONS, loaded: false });
    render(<WorkspacePanel {...props} />);
    expect(screen.queryAllByRole('img')).toEqual([]);
    act(() => publishSignals({ failingCrons: 1, tasks: [{ id: 't', review: true, running: false, sessions: [] }] }));
    expect(screen.getByRole('tab', { name: 'Crons One failed' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Tasks Waiting on you' })).toBeInTheDocument();
    act(() => publishSignals({ failingCrons: 0, tasks: [] }));
    expect(screen.queryAllByRole('img')).toEqual([]);
  });

  it('takes the word of the open Crons tab, which reads more often', () => {
    act(() => publishSignals({ failingCrons: 0 }));
    const failed = { id: 'a', enabled: true, scheduleKind: 'every' as const, lastStatus: 'error', lastRun: new Date().toISOString() };
    mockUseCrons.mockReturnValue({ ...CRONS, jobs: [failed, { ...failed, id: 'b', enabled: false }, { ...failed, id: 'c', running: true }] });
    render(<WorkspacePanel {...props} />);
    expect(screen.getByRole('tab', { name: 'Crons One failed' })).toBeInTheDocument();
  });

  it('focusRequest for crons selects the Crons tab', () => {
    const { rerender } = render(<WorkspacePanel {...props} />);
    expect(openTab()).toBe('Agents');

    rerender(<WorkspacePanel {...props} focusRequest={{ tab: 'crons', cronId: 'cron-7', nonce: 101 }} />);

    expect(openTab()).toBe('Crons');
    expect(screen.getByTestId('crons-tab')).toHaveAttribute('data-focus-cron', 'cron-7');
  });

  it('applies a focusRequest that is already set when the panel mounts', () => {
    render(
      <WorkspacePanel
        {...props}
        focusRequest={{ tab: 'crons', cronId: 'cron-7', nonce: 102 }}
      />,
    );

    expect(openTab()).toBe('Crons');
    expect(screen.getByTestId('crons-tab')).toHaveAttribute('data-focus-cron', 'cron-7');
  });

  it('does not replay a focusRequest it already applied when the panel mounts afresh', () => {
    const asked = { ...props, focusRequest: { tab: 'crons' as const, cronId: 'cron-7', nonce: 105 } };
    const first = render(<WorkspacePanel {...asked} />);
    expect(openTab()).toBe('Crons');
    first.unmount();

    // The compact panel mounts again on the next open, with the same request still set.
    act(() => remember('memory'));
    render(<WorkspacePanel {...asked} />);

    expect(openTab()).toBe('Memory');
    expect(screen.queryByTestId('crons-tab')).not.toBeInTheDocument();
  });

  it('applies a focusRequest once per nonce, so the operator can move on', () => {
    const { rerender } = render(
      <WorkspacePanel {...props} focusRequest={{ tab: 'crons', cronId: 'cron-7', nonce: 103 }} />,
    );
    expect(openTab()).toBe('Crons');

    fireEvent.click(tab('Config'));
    expect(openTab()).toBe('Config');

    rerender(<WorkspacePanel {...props} focusRequest={{ tab: 'crons', cronId: 'cron-7', nonce: 103 }} />);
    expect(openTab()).toBe('Config');

    rerender(<WorkspacePanel {...props} focusRequest={{ tab: 'crons', cronId: 'cron-7', nonce: 104 }} />);
    expect(openTab()).toBe('Crons');
  });

  it('forwards each request nonce to the Crons tab, even for the same cron', () => {
    const { rerender } = render(
      <WorkspacePanel {...props} focusRequest={{ tab: 'crons', cronId: 'cron-7', nonce: 106 }} />,
    );
    expect(screen.getByTestId('crons-tab')).toHaveAttribute('data-focus-nonce', '106');

    rerender(<WorkspacePanel {...props} focusRequest={{ tab: 'crons', cronId: 'cron-7', nonce: 107 }} />);
    expect(screen.getByTestId('crons-tab')).toHaveAttribute('data-focus-cron', 'cron-7');
    expect(screen.getByTestId('crons-tab')).toHaveAttribute('data-focus-nonce', '107');
  });

  it('fills the window for the four wide tabs, and Escape brings it back without stopping a reply', () => {
    render(<WorkspacePanel {...props} />);
    expect(screen.queryByRole('button', { name: 'Use the whole window' })).toBeNull();
    fireEvent.click(tab('Crons'));
    fireEvent.click(screen.getByRole('button', { name: 'Use the whole window' }));
    const back = screen.getByRole('button', { name: 'Back beside the chat' });
    // An event that was used up is no longer the shortcut's
    expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(false);
    expect(back).toHaveAccessibleName('Use the whole window');
    expect(back).toHaveFocus();
    expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(true);
  });

  it('leaves Escape alone while another view is in front, and is still whole after it', () => {
    const { rerender } = render(<WorkspacePanel {...props} />);
    fireEvent.click(tab('Crons'));
    fireEvent.click(screen.getByRole('button', { name: 'Use the whole window' }));
    rerender(<WorkspacePanel {...props} inView={false} />);
    expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(true);
    expect(screen.getByRole('button', { name: 'Back beside the chat' })).toBeInTheDocument();
    rerender(<WorkspacePanel {...props} />);
    expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(false);
  });

  it('leads from the two buttons of the compact layout to Agents and to the wide tab that was open last', () => {
    const first = render(<WorkspacePanel {...props} compact />);
    fireEvent.click(tab('Config'));
    expect(screen.queryByRole('button', { name: 'Use the whole window' })).toBeNull();
    first.unmount();
    const second = render(<WorkspacePanel {...props} compact opensAt="agents" />);
    expect(openTab()).toBe('Agents');
    second.unmount();
    render(<WorkspacePanel {...props} compact opensAt="wide" />);
    expect(openTab()).toBe('Config');
  });

  it('says in every tab since when it is not connected, keeps all of it readable, and changes nothing', () => {
    remember('crons');
    const view = render(<WorkspacePanel {...props} />);
    gateway.connectionState = 'reconnecting';
    gateway.lostAt = new Date().setHours(0, 4, 0, 0);
    view.rerender(<WorkspacePanel {...props} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Not connected since 00:04This is how things were then. Nerve keeps trying.');
    expect(screen.getByTestId('crons-tab')).toBeVisible();

    const button = screen.getByRole('button', { name: 'Run now' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(button);
    expect(run).not.toHaveBeenCalled();
    expect(screen.getByText('Not connected, so nothing was changed.', { selector: '.toast *' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try now' }));
    expect(gateway.retryNow).toHaveBeenCalledOnce();
    expect(screen.getByRole('alert')).toHaveTextContent('Trying now.');

    fireEvent.click(tab('Tasks'));
    expect(screen.getAllByRole('alert')).toHaveLength(1);

    gateway.connectionState = 'connected';
    gateway.lostAt = null;
    view.rerender(<WorkspacePanel {...props} />);
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(tab('Crons'));
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
    expect(run).toHaveBeenCalledOnce();
  });
});
