import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import type { GranularAgentState, Session } from '@/types';
import { SessionList } from './SessionList';

vi.mock('@/components/skeletons', () => ({
  SessionSkeletonGroup: ({ count = 4 }: { count?: number }) => (
    <div data-testid="session-skeleton-group">Loading {count}</div>
  ),
}));

const MAIN: Session = { sessionKey: 'agent:main:main', label: 'Main' };
const at = (state: Omit<GranularAgentState, 'since'>): GranularAgentState => ({ since: 0, ...state });

function renderList(props: Partial<React.ComponentProps<typeof SessionList>> = {}) {
  const tree = (extra: Partial<React.ComponentProps<typeof SessionList>>) => (
    <SessionList
      sessions={[MAIN]}
      currentSession=""
      busyState={{}}
      onSelect={() => {}}
      onRefresh={() => {}}
      {...props}
      {...extra}
    />
  );
  const view = render(tree({}));
  return { ...view, update: (extra: Partial<React.ComponentProps<typeof SessionList>>) => view.rerender(tree(extra)) };
}

const slot = (container: HTMLElement) => container.querySelector<HTMLElement>('.pane-morph')!;
const metaLines = (container: HTMLElement) => Array.from(container.querySelectorAll<HTMLElement>('.meta-swap-line'));

describe('SessionList live rows', () => {
  afterEach(() => { vi.useRealTimers(); });

  it.each([false, true])('says that a row waits for its model, with the time left (night=%s)', (night) => {
    const key = MAIN.sessionKey!;
    const retry = { message: 'Provider temporarily unavailable. Retrying in 90s (6/8).', retryAt: Date.now() + 30_000 };
    const props = { night, busyState: { [key]: true }, agentStatus: { [key]: at({ status: 'THINKING', retry }) } };
    const { container, update } = renderList(props);
    // A narrow row keeps the part with the time; the whole sentence is in its title and its pane's name.
    expect(screen.getByText('Retrying in 30s (6/8).')).toBeInTheDocument();
    expect(screen.getAllByTitle(retry.message).length).toBeGreaterThan(0);
    expect(screen.getByRole('img', { name: retry.message })).toHaveAttribute('data-state', 'live');
    update({ agentStatus: { [key]: at({ status: 'THINKING' }) } });
    expect(container).not.toHaveTextContent('Retrying');
  });

  it('shows a thinking row as a turning square named Thinking', () => {
    const { container } = renderList({
      busyState: { [MAIN.sessionKey!]: true },
      agentStatus: { [MAIN.sessionKey!]: at({ status: 'THINKING' }) },
    });

    expect(screen.getByRole('img', { name: 'Thinking' })).toBe(slot(container));
    expect(slot(container)).toHaveAttribute('data-state', 'live');
    expect(slot(container)).toHaveAttribute('data-activity', 'thinking');
    expect(metaLines(container)).toHaveLength(1);
    expect(metaLines(container)[0]).toHaveTextContent('thinking');
  });

  it('shows a writing row as a pill named Writing, with the status word beside the name', () => {
    const { container } = renderList({
      busyState: { [MAIN.sessionKey!]: true },
      agentStatus: { [MAIN.sessionKey!]: at({ status: 'STREAMING' }) },
    });

    expect(screen.getByRole('img', { name: 'Writing' })).toBe(slot(container));
    expect(slot(container)).toHaveAttribute('data-activity', 'streaming');
    expect(metaLines(container)[0]).toHaveTextContent('streaming');
  });

  it('shows a tool run as a gauge named for the tool, with the tool and what it does', () => {
    const { container } = renderList({
      busyState: { [MAIN.sessionKey!]: true },
      agentStatus: { [MAIN.sessionKey!]: at({ status: 'THINKING', toolName: 'read', toolDescription: 'reading src/types.ts', toolSeq: 1 }) },
    });

    expect(screen.getByRole('img', { name: 'Running read' })).toBe(slot(container));
    expect(slot(container)).toHaveAttribute('data-activity', 'tool');
    const [line] = metaLines(container);
    expect(line).toHaveTextContent('read reading src/types.ts');
    expect(line.querySelector('.text-foreground')).toHaveTextContent('read');
    // It truncates the way the meta did before: the live text gives up width first
    expect(line.parentElement).toHaveClass('min-w-0', 'shrink-[3]');
  });

  it('brings the next call to the same tool, with its description, to the row', () => {
    const first = at({ status: 'THINKING', toolName: 'read', toolDescription: 'reading a.ts', toolSeq: 1 });
    const { container, update } = renderList({
      busyState: { [MAIN.sessionKey!]: true },
      agentStatus: { [MAIN.sessionKey!]: first },
    });
    expect(metaLines(container)[0]).toHaveTextContent('read reading a.ts');
    const firstFill = container.querySelector('.pane-fill');

    update({
      busyState: { [MAIN.sessionKey!]: true },
      agentStatus: { [MAIN.sessionKey!]: at({ status: 'THINKING', toolName: 'read', toolDescription: 'reading b.ts', toolSeq: 2 }) },
    });

    const lines = metaLines(container);
    expect(lines[lines.length - 1]).toHaveTextContent('read reading b.ts');
    expect(container.querySelector('.pane-fill')).not.toBe(firstFill);
    expect(container.querySelector('.pane-pop')).toHaveAttribute('data-pop', 'a');
    expect(screen.getByRole('img', { name: 'Running read' })).toBeInTheDocument();
  });

  it('does not infer growth when a subagent first reports a total after a gap', () => {
    const child = { sessionKey: 'agent:main:subagent:scan', label: 'Scan' };
    const { update } = renderList({ sessions: [MAIN, { ...child, totalTokens: 0 }] });
    update({ sessions: [MAIN, child] });
    update({ sessions: [MAIN, { ...child, totalTokens: 12_000 }] });
    expect(screen.getAllByRole('img', { name: 'Idle' })).toHaveLength(2);
    update({ sessions: [MAIN, { ...child, totalTokens: 20_000 }] });
    expect(screen.getByRole('img', { name: 'Running' })).toBeInTheDocument();
  });

  it('drops a stale live count when the total disappears, even with streaming activity', () => {
    const { container, update } = renderList({
      sessions: [{ ...MAIN, totalTokens: 12_000 }],
      busyState: { [MAIN.sessionKey!]: true },
      agentStatus: { [MAIN.sessionKey!]: at({ status: 'STREAMING' }) },
    });
    const count = () => container.querySelector('.tabular.text-live-text');
    expect(count()).toHaveTextContent('12k');
    update({ sessions: [MAIN], streamedTokens: { [MAIN.sessionKey!]: 500 } });
    expect(count()).toBeNull();
    expect(screen.getByRole('img', { name: 'Writing' })).toBeInTheDocument();
    update({ sessions: [{ ...MAIN, totalTokens: 0 }] });
    expect(count()).toHaveTextContent('0');
  });

  it('adds what a writing agent has streamed this run to the count on the right of its row', () => {
    // The count eases over 700 ms of animation frames. Drive the frames ourselves: on real time a
    // loaded test run can paint too few frames before a wait gives up (it failed at 13k of 18k).
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    const { container, update } = renderList({
      sessions: [{ ...MAIN, totalTokens: 12_000 }],
      busyState: { [MAIN.sessionKey!]: true },
      agentStatus: { [MAIN.sessionKey!]: at({ status: 'STREAMING' }) },
    });
    const count = () => container.querySelector('.tabular.text-live-text')?.textContent;
    expect(count()).toBe('12k');

    update({
      sessions: [{ ...MAIN, totalTokens: 12_000 }],
      busyState: { [MAIN.sessionKey!]: true },
      agentStatus: { [MAIN.sessionKey!]: at({ status: 'STREAMING' }) },
      streamedTokens: { [MAIN.sessionKey!]: 6_000 },
    });
    // The count eases to its new value: partway after a few frames, exact once the 700 ms are up.
    act(() => { vi.advanceTimersByTime(100); });
    expect(count()).toBe('14k');
    act(() => { vi.runAllTimers(); });
    expect(count()).toBe('18k');
  });

  it('keeps waiting on you, failed and idle rows as the plain pane, with their words and labels', () => {
    const sessions: Session[] = [
      MAIN,
      { sessionKey: 'agent:reviewer:main', label: 'Reviewer' },
      { sessionKey: 'agent:ops:main', label: 'Ops' },
      { sessionKey: 'agent:docs:main', label: 'Docs' },
    ];
    const { container } = renderList({
      sessions,
      busyState: { [MAIN.sessionKey!]: true },
      agentStatus: {
        [MAIN.sessionKey!]: at({ status: 'THINKING', toolName: 'exec', toolDescription: 'git status', toolSeq: 4 }),
        'agent:ops:main': at({ status: 'ERROR' }),
      },
      unreadSessions: { 'agent:reviewer:main': true },
    });

    expect(screen.getByRole('img', { name: 'Running exec' })).toBeInTheDocument();
    expect(screen.getByText('waiting on you')).toBeInTheDocument();
    expect(screen.getByText('error')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Idle' })).toHaveAttribute('data-state', 'off');
    const slotOf = (label: string) => screen.getByText(label, { exact: true }).closest('.group')!.querySelector<HTMLElement>('.pane-morph')!;
    const slots = [screen.getByRole('img', { name: 'Running exec' }), slotOf('Reviewer'), slotOf('Ops'), slotOf('Docs')];
    expect(slots.map((el) => el.getAttribute('data-state'))).toEqual(['live', 'operator', 'error', 'off']);
    expect(slots.map((el) => el.getAttribute('data-activity'))).toEqual(['tool', null, null, null]);
    expect(container.querySelectorAll('.pane-morph')).toHaveLength(4);
  });

  it('gives a cron row the plain live pane: it has no granular status to show', () => {
    const cron: Session = { sessionKey: 'agent:main:cron:daily', label: 'Daily digest' };
    const { container } = renderList({
      sessions: [MAIN, cron],
      busyState: { [cron.sessionKey!]: true },
      agentStatus: { [cron.sessionKey!]: at({ status: 'THINKING', toolName: 'read', toolDescription: 'reading a.ts', toolSeq: 1 }) },
    });

    const cronSlot = Array.from(container.querySelectorAll<HTMLElement>('.pane-morph'))[1];
    expect(cronSlot).toHaveAttribute('data-state', 'live');
    expect(cronSlot).not.toHaveAttribute('data-activity');
    expect(cronSlot).toHaveAttribute('aria-label', 'Running');
    expect(screen.queryByText(/reading a\.ts/)).toBeNull();
  });
});
