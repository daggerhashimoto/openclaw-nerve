import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { Session } from '@/types';
import { SessionList } from './SessionList';
import { AGENT_HUES, resetAgentHues } from '@/lib/agentColors';

vi.mock('@/components/skeletons', () => ({
  SessionSkeletonGroup: ({ count = 4 }: { count?: number }) => (
    <div data-testid="session-skeleton-group">Loading {count}</div>
  ),
}));

function renderSessionList(props: Partial<React.ComponentProps<typeof SessionList>> = {}) {
  return render(
    <SessionList
      sessions={[]}
      currentSession=""
      busyState={{}}
      onSelect={() => {}}
      onRefresh={() => {}}
      {...props}
    />,
  );
}

describe('SessionList over a dropped line', () => {
  it('does not take what a subagent wrote while the line was down for work going on now', () => {
    const sub = (totalTokens: number): Session => ({
      sessionKey: 'agent:main:subagent:one', parentSessionKey: 'agent:main:main', label: 'Audit', totalTokens, status: 'done', hasActiveRun: false,
    });
    const main: Session = { sessionKey: 'agent:main:main', label: 'Main' };
    const list = (rows: Session[], isStale: boolean) => (
      <SessionList sessions={rows} isStale={isStale} currentSession="agent:main:subagent:one" busyState={{}} onSelect={() => {}} onRefresh={() => {}} />
    );
    const { container, rerender } = render(list([main, sub(10_000)], false));
    const before = sub(10_000);
    rerender(list([main, before], true));
    // The first list of the new connection: it grew, and it ended.
    rerender(list([main, sub(90_000)], false));
    expect(screen.getByText('Audit')).toBeInTheDocument();
    expect(container.querySelector('.pane[data-state="live"]')).toBeNull();
    // Growth between two lists of one connection still shows as work.
    rerender(list([main, sub(150_000)], false));
    expect(container.querySelector('.pane[data-state="live"]')).not.toBeNull();
  });
});

describe('SessionList empty state', () => {
  it('shows the empty state when all sessions are filtered out of the agent sidebar', () => {
    const sessions: Session[] = [
      { sessionKey: 'discord:sean', label: 'Discord Root' },
      { sessionKey: 'whatsapp:sean', label: 'WhatsApp Root' },
    ];

    renderSessionList({ sessions });

    expect(screen.getByText('No active sessions')).toBeInTheDocument();
  });

  it('shows orphaned agent descendants instead of the empty state when cleanup removed the root row', () => {
    const sessions: Session[] = [
      { sessionKey: 'agent:main:telegram:direct:123', displayName: 'Telegram DM' },
      { sessionKey: 'agent:reviewer:subagent:abc123', label: 'Worker' },
      { sessionKey: 'discord:sean', label: 'Discord Root' },
    ];

    renderSessionList({ sessions });

    expect(screen.getByText('Telegram DM')).toBeInTheDocument();
    expect(screen.getByText('Worker')).toBeInTheDocument();
    expect(screen.queryByText('No active sessions')).not.toBeInTheDocument();
  });

  it('leads each row with a pane and names the state in plain text', () => {
    const sessions: Session[] = [
      { sessionKey: 'agent:main:main', label: 'Main' },
      { sessionKey: 'agent:reviewer:main', label: 'Reviewer' },
      { sessionKey: 'agent:ops:main', label: 'Ops' },
    ];

    const { container } = renderSessionList({
      sessions,
      busyState: { 'agent:main:main': true },
      agentStatus: { 'agent:main:main': { status: 'THINKING', since: 0 } },
      unreadSessions: { 'agent:reviewer:main': true },
    });

    expect(screen.getByRole('img', { name: 'Thinking' })).toHaveAttribute('data-state', 'live');
    expect(screen.getByText('waiting on you')).toBeInTheDocument();
    // Idle rows say nothing on the right; the dark pane carries the accessible name instead
    expect(screen.queryByText('idle')).toBeNull();
    expect(screen.getByRole('img', { name: 'Idle' })).toHaveAttribute('data-state', 'off');
    expect(container.querySelectorAll('.pane[data-state="operator"]')).toHaveLength(1);
    expect(container.querySelector('.animate-pulse')).toBeNull();
  });

  it('tints each row pane with the agent family hue, shaded for children, and lets the operator pick one', () => {
    resetAgentHues();
    const sessions: Session[] = [
      { sessionKey: 'agent:main:main', label: 'Main' },
      { sessionKey: 'agent:main:subagent:scan', label: 'Scan' },
      { sessionKey: 'agent:ops:main', label: 'Ops' },
    ];
    const [mint, lilac, aqua] = AGENT_HUES.map((hue) => hue.hex);

    const { container } = renderSessionList({ sessions });

    // Rows in tree order: Main, its subagent Scan (a lighter shade), then Ops
    const rowHues = () => Array.from(container.querySelectorAll<HTMLElement>('.pane-hued'))
      .map((pane) => pane.style.getPropertyValue('--pane-hue'));
    expect(rowHues()).toEqual([mint, `color-mix(in srgb, ${mint} 62%, white)`, lilac]);

    // Root rows offer a colour action; children do not
    const colourButtons = screen.getAllByRole('button', { name: 'Agent colour' });
    expect(colourButtons).toHaveLength(2);

    fireEvent.click(colourButtons[1]);
    const swatches = within(screen.getByRole('group', { name: 'Agent colour' })).getAllByRole('button');
    expect(swatches).toHaveLength(AGENT_HUES.length);
    fireEvent.click(within(screen.getByRole('group', { name: 'Agent colour' })).getByRole('button', { name: 'Aqua' }));

    expect(rowHues()[2]).toBe(aqua);
    expect(JSON.parse(localStorage.getItem('nerve:agent-hue-picks') ?? '{}')).toEqual({ ops: aqua });
  });

  it('shows the loading skeleton when loading and all sessions are filtered out', () => {
    const sessions: Session[] = [
      { sessionKey: 'discord:sean', label: 'Discord Root' },
    ];

    renderSessionList({ sessions, isLoading: true });

    expect(screen.getByTestId('session-skeleton-group')).toBeInTheDocument();
    expect(screen.queryByText('No active sessions')).not.toBeInTheDocument();
  });

  it('starts cron parent rows collapsed with Expand chevron and toggles to show run children', () => {
    const sessions: Session[] = [
      { sessionKey: 'agent:main:main', label: 'Main' },
      { sessionKey: 'agent:main:cron:nightly', label: 'Nightly' },
      { sessionKey: 'agent:main:cron:nightly:run:r1', label: 'Run 1' },
    ];

    renderSessionList({ sessions });

    // Cron parent starts collapsed: child run is hidden and chevron offers Expand
    expect(screen.queryByText('Run 1')).toBeNull();
    const expandBtn = screen.getByRole('button', { name: 'Expand' });
    fireEvent.click(expandBtn);

    expect(screen.getByText('Run 1')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Collapse' })).toHaveLength(2);
  });

  it('expands the active cron run parent on initial render while keeping other cron parents collapsed', () => {
    const sessions: Session[] = [
      { sessionKey: 'agent:main:main', label: 'Main' },
      { sessionKey: 'agent:main:cron:nightly', label: 'Nightly' },
      { sessionKey: 'agent:main:cron:nightly:run:r1', label: 'Run 1' },
      { sessionKey: 'agent:main:cron:hourly', label: 'Hourly' },
      { sessionKey: 'agent:main:cron:hourly:run:h1', label: 'Hourly Run 1' },
    ];

    renderSessionList({
      sessions,
      currentSession: 'agent:main:cron:nightly:run:r1',
    });

    // Active cron run is visible under its auto-expanded parent; unrelated cron stays collapsed
    expect(screen.getByText('Run 1')).toBeInTheDocument();
    expect(screen.queryByText('Hourly Run 1')).toBeNull();
  });

  it('derives failed session pane state from shared helpers and raises active model subline contrast', () => {
    const sessions: Session[] = [
      { sessionKey: 'agent:main:main', label: 'Main', model: 'anthropic/claude-opus-4-6' },
      { sessionKey: 'agent:ops:main', label: 'Ops', status: 'failed', busy: true },
    ];

    renderSessionList({
      sessions,
      currentSession: 'agent:main:main',
      busyState: { 'agent:ops:main': true },
    });

    // Terminal failed session must render error state instead of running
    expect(screen.getByText('error')).toBeInTheDocument();
    // Active row model subline uses higher-contrast foreground class and shrinks before the label
    const modelText = screen.getByText('claude-opus-4-6');
    expect(modelText.parentElement).toHaveClass('text-foreground/85', 'min-w-0');
  });
});
