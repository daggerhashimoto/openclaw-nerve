import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Session } from '@/types';
import { SessionList } from './SessionList';

function renderSessionList(props: Partial<React.ComponentProps<typeof SessionList>> = {}) {
  return render(
    <SessionList
      sessions={[]}
      currentSession=""
      busyState={{}}
      onSelect={() => {}}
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
      <SessionList sessions={rows} isStale={isStale} currentSession="agent:main:subagent:one" busyState={{}} onSelect={() => {}} />
    );
    const { container, rerender } = render(list([main, sub(10_000)], false));
    const before = sub(10_000);
    rerender(list([main, before], true));
    // The first list of the new connection: it grew, and it ended.
    rerender(list([main, sub(90_000)], false));
    expect(screen.getByText('Audit')).toBeInTheDocument();
    expect(container.querySelector('.lamp[data-state="live"]')).toBeNull();
    // Growth between two lists of one connection still shows as work.
    rerender(list([main, sub(150_000)], false));
    expect(container.querySelector('.lamp[data-state="live"]')).not.toBeNull();
  });
});

describe('SessionList empty state', () => {
  it('shows the empty state when all sessions are filtered out of the agent sidebar', () => {
    const sessions: Session[] = [
      { sessionKey: 'discord:sean', label: 'Discord Root' },
      { sessionKey: 'whatsapp:sean', label: 'WhatsApp Root' },
    ];

    renderSessionList({ sessions });

    expect(screen.getByRole('heading', { name: 'No agents yet' })).toBeInTheDocument();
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
    expect(screen.queryByText('No agents yet')).not.toBeInTheDocument();
  });

  it('says one thing per row, and lights an agent key or a lamp for it', () => {
    const { container } = renderSessionList({
      sessions: [
        { sessionKey: 'agent:main:main', label: 'Studio', model: 'claude-sonnet-5-5', modelProvider: 'anthropic' },
        { sessionKey: 'agent:main:subagent:scan', label: 'Scan', startedAt: Date.now() - 307_000, status: 'running' },
        { sessionKey: 'agent:reviewer:main', label: 'Reviewer' },
        { sessionKey: 'agent:reviewer:subagent:diff', label: 'Diff' },
      ],
      unreadSessions: { 'agent:reviewer:main': true },
      awaitingSessions: { 'agent:reviewer:subagent:diff': true },
    });

    expect(screen.getByText('Sonnet 5.5')).toBeInTheDocument();
    expect(screen.getByText('5:07')).toBeInTheDocument();
    expect(screen.getByText('new reply')).toBeInTheDocument();
    expect(screen.getByText('asks you')).toBeInTheDocument();
    const lit = Array.from(container.querySelectorAll<HTMLElement>('.agents-row')).map((row) => row.querySelector<HTMLElement>('.agent-key, .lamp')!.dataset.state);
    expect(lit).toEqual(['off', 'live', 'operator', 'operator']);
  });

  it('gives no agent a color of its own: every row at rest has the same key or the same hollow lamp', () => {
    const { container } = renderSessionList({
      sessions: [
        { sessionKey: 'agent:main:main', label: 'Main' },
        { sessionKey: 'agent:main:subagent:scan', label: 'Scan' },
        { sessionKey: 'agent:ops:main', label: 'Ops' },
      ],
    });

    const lamps = Array.from(container.querySelectorAll<HTMLElement>('.lamp, .agents-row .agent-key'));
    expect(lamps.map((lamp) => lamp.dataset.state)).toEqual(['off', 'off', 'off']);
    expect(lamps.every((lamp) => !lamp.getAttribute('style'))).toBe(true);
    expect(screen.queryByRole('button', { name: 'Agent colour' })).toBeNull();
  });

  it('says that it loads only once that takes a while, and why it did not load', () => {
    vi.useFakeTimers();
    try {
      const { rerender } = renderSessionList({ isReady: false });
      expect(screen.queryByText('Loading agents')).toBeNull();
      expect(screen.queryByText('No agents yet')).toBeNull();
      act(() => { vi.advanceTimersByTime(300); });
      expect(screen.getByRole('status')).toHaveTextContent('Loading agents');

      const onRetry = vi.fn();
      rerender(<SessionList sessions={[]} currentSession="" busyState={{}} onSelect={() => {}} isReady={false} loadError="Timeout" onRetry={onRetry} />);
      expect(screen.getByRole('alert')).toHaveTextContent('The agents did not loadThe gateway took too long to answer.');
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(onRetry).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the rows when a reload fails, with one line and another try', () => {
    renderSessionList({ sessions: [{ sessionKey: 'agent:main:main', label: 'Studio' }], loadError: 'Timeout', onRetry: vi.fn() });
    expect(screen.getByText('Studio')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Could not refresh. The gateway took too long to answer. Retry');
  });

  it('starts cron parent rows collapsed with Expand chevron and toggles to show run children', () => {
    const sessions: Session[] = [
      { sessionKey: 'agent:main:main', label: 'Studio' },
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
      { sessionKey: 'agent:main:main', label: 'Studio' },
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

  it('takes a run the gateway recorded as failed for failed, whatever else still says it works', () => {
    renderSessionList({
      sessions: [{ sessionKey: 'agent:ops:main', label: 'Ops', status: 'failed', busy: true, endedAt: new Date().setHours(0, 5, 0, 0) }],
      busyState: { 'agent:ops:main': true },
    });
    expect(screen.getByText('failed 00:05')).toBeInTheDocument();
  });

  it('starts a long family below a chat folded, with the most urgent thing inside it, but never the chats of an agent', () => {
    const jobs = Array.from({ length: 6 }, (_, i) => ({ sessionKey: `agent:main:subagent:${i}`, label: `Job ${i}`, parentSessionKey: 'agent:main:subagent:lead' }));
    const sessions = [
      { sessionKey: 'agent:main:main', label: 'Studio' },
      ...Array.from({ length: 6 }, (_, i) => ({ sessionKey: `agent:main:telegram:direct:${i}`, label: `Friend ${i}` })),
      { sessionKey: 'agent:main:subagent:lead', label: 'Lead' },
      ...jobs,
    ];
    const signals = { unreadSessions: { [jobs[1].sessionKey]: true }, awaitingSessions: { [jobs[2].sessionKey]: true } };
    const { rerender } = renderSessionList({ sessions, ...signals });
    expect(screen.getByText('Friend 5')).toBeInTheDocument();
    expect(screen.queryByText('Job 2')).toBeNull();
    expect(screen.getByText('1 asks you')).toBeInTheDocument();
    // The open chat is always in the list
    rerender(<SessionList sessions={sessions} currentSession={jobs[3].sessionKey} busyState={{}} onSelect={() => {}} {...signals} />);
    expect(screen.getByText('Job 2')).toBeInTheDocument();
  });

  it('goes from row to row with the arrow keys, and folds with Left and Right', () => {
    renderSessionList({
      sessions: [
        { sessionKey: 'agent:main:main', label: 'Studio' },
        { sessionKey: 'agent:main:subagent:a', label: 'Scan' },
        { sessionKey: 'agent:ops:main', label: 'Ops' },
      ],
    });
    const row = (label: string) => screen.getByText(label).closest('button')!;
    row('Studio').focus();
    fireEvent.keyDown(row('Studio'), { key: 'ArrowDown' });
    expect(row('Scan')).toHaveFocus();
    fireEvent.keyDown(row('Scan'), { key: 'End' });
    expect(row('Ops')).toHaveFocus();
    fireEvent.keyDown(row('Ops'), { key: 'Home' });
    expect(row('Studio')).toHaveFocus();
    fireEvent.keyDown(row('Studio'), { key: 'ArrowLeft' });
    expect(screen.queryByText('Scan')).toBeNull();
    fireEvent.keyDown(row('Studio'), { key: 'ArrowRight' });
    expect(screen.getByText('Scan')).toBeInTheDocument();
  });
});
