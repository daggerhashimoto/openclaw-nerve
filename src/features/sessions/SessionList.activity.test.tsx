import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, renderHook } from '@testing-library/react';
import { PanelContext, type PanelValue } from '@/features/workspace/panel/panelContext';
import { publishSignals, resetSignals } from '@/features/workspace/panel/signals';
import type { GranularAgentState, Session } from '@/types';
import { useSeen } from '@/features/attention/useSeen';
import { SessionList } from './SessionList';

const MAIN: Session = { sessionKey: 'agent:main:main', label: 'Studio' };
const KEY = MAIN.sessionKey!;
const at = (state: Omit<GranularAgentState, 'since'>): GranularAgentState => ({ since: 0, ...state });

type Props = Partial<React.ComponentProps<typeof SessionList>>;

function renderList(props: Props = {}, since: number | null = null) {
  const tree = (extra: Props, cut: number | null) => (
    <PanelContext.Provider value={{ ...PANEL, lost: { ...PANEL.lost, since: cut } }}>
      <SessionList sessions={[MAIN]} currentSession="" busyState={{}} onSelect={() => {}} {...props} {...extra} />
    </PanelContext.Provider>
  );
  const view = render(tree({}, since));
  return { ...view, update: (extra: Props, cut: number | null = since) => view.rerender(tree(extra, cut)) };
}

const PANEL: PanelValue = {
  tab: 'agents', active: true, wide: false, compact: false, request: null, tell: vi.fn(), lost: { since: null, trying: false, tryNow: vi.fn() },
};

/** The card beside a row, opened the way a pointer does. */
function openCard(label: string): HTMLElement {
  fireEvent.mouseEnter(screen.getByText(label));
  act(() => { vi.advanceTimersByTime(500); });
  return document.querySelector<HTMLElement>('.chat-card')!;
}

describe('SessionList live rows', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 23, 10, 26, 20));
    resetSignals();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('is quiet about a failure that was seen on the Desk or in the chat, and tells the next one', () => {
    localStorage.clear();
    const ended = Date.now() - 60_000;
    const fails = (startedAt: number) => ({ sessions: [{ ...MAIN, status: 'failed', startedAt, endedAt: ended }] });
    const { container, update } = renderList(fails(ended - 5_000));
    expect(container).toHaveTextContent('failed');
    const chat = renderHook(() => useSeen({ active: false }));
    act(() => { chat.result.current.mark([`sessions:${KEY}:session-failed:${ended - 5_000}`]); });
    expect(container).not.toHaveTextContent('failed');
    update(fails(ended - 1_000));
    expect(container).toHaveTextContent('failed');
    localStorage.clear();
  });

  it('says that a row waits for its model, with the time left', () => {
    const retry = { message: 'Provider temporarily unavailable. Retrying in 90s (6/8).', retryAt: Date.now() + 30_000 };
    const { container, update } = renderList({ busyState: { [KEY]: true }, agentStatus: { [KEY]: at({ status: 'THINKING', retry }) } });
    // A narrow row keeps the part with the time; the whole sentence is in its title
    expect(screen.getByText('Retrying in 30s (6/8).')).toBeInTheDocument();
    expect(screen.getAllByTitle(retry.message).length).toBeGreaterThan(0);
    update({ agentStatus: { [KEY]: at({ status: 'THINKING' }) } });
    expect(container).not.toHaveTextContent('Retrying');
  });

  it('counts how long a run has been going, and says only "working" where no start is recorded', () => {
    const { update } = renderList({ sessions: [{ ...MAIN, startedAt: Date.now() - 160_000, status: 'running' }] });
    expect(screen.getByText('2:40')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(3000); });
    expect(screen.getByText('2:43')).toBeInTheDocument();
    // The start of the run before it is no start of this one
    update({ sessions: [{ ...MAIN, startedAt: 1, endedAt: 2 }], busyState: { [KEY]: true } });
    expect(screen.getByText('working')).toBeInTheDocument();
    // The open chat knows its own run
    update({ sessions: [{ ...MAIN, startedAt: 1, endedAt: 2 }], busyState: { [KEY]: true }, currentSession: KEY, currentRunStartedAt: Date.now() - 5000 });
    expect(screen.getByText('0:05')).toBeInTheDocument();
  });

  it('leaves the step and the tokens to the card beside the row', () => {
    const { container, update } = renderList({
      sessions: [MAIN, { sessionKey: 'agent:main:subagent:scan', label: 'Scan', totalTokens: 12_000 }],
      busyState: { 'agent:main:subagent:scan': true },
      agentStatus: { 'agent:main:subagent:scan': at({ status: 'THINKING', toolName: 'read', toolDescription: 'reading src/types.ts', toolSeq: 1 }) },
      streamedTokens: { 'agent:main:subagent:scan': 6_000 },
    });
    expect(container).not.toHaveTextContent('12k');
    expect(screen.getByRole('img', { name: 'Running read' })).toHaveAttribute('data-state', 'live');
    expect(openCard('Scan')).toHaveTextContent('Nowread · reading src/types.ts');
    expect(document.querySelector('.chat-card')).toHaveTextContent('18k');
    update({ agentStatus: { 'agent:main:subagent:scan': at({ status: 'STREAMING' }) } });
    expect(document.querySelector('.chat-card')).toHaveTextContent('NowWriting');
  });

  it('shows the start of a reply nobody has read in the card', () => {
    renderList({ unreadSessions: { [KEY]: true }, replyMarkers: new Map([[KEY, { preview: 'Report is ready', received: 123 }]]) });
    expect(screen.getByText('new reply')).toBeInTheDocument();
    expect(screen.queryByText('Report is ready')).toBeNull();
    expect(openCard('Studio')).toHaveTextContent('Report is ready');
  });

  it('does not infer growth when a subagent first reports a total after a gap', () => {
    const child = { sessionKey: 'agent:main:subagent:scan', label: 'Scan' };
    const { update } = renderList({ sessions: [MAIN, { ...child, totalTokens: 0 }] });
    update({ sessions: [MAIN, child] });
    update({ sessions: [MAIN, { ...child, totalTokens: 12_000 }] });
    expect(screen.queryByText('working')).toBeNull();
    update({ sessions: [MAIN, { ...child, totalTokens: 20_000 }] });
    expect(screen.getByText('working')).toBeInTheDocument();
  });

  it('shows what waits for an OK and what waits in Review, as the board reader tells it', () => {
    const deploy = 'agent:main:subagent:deploy';
    const retry = 'agent:main:subagent:retry';
    const { update } = renderList({ sessions: [MAIN, { sessionKey: deploy, label: 'Deploy' }, { sessionKey: retry, label: 'Fix the test' }] });
    act(() => publishSignals({ approvals: [deploy], tasks: [{ id: 't', review: true, running: false, sessions: [retry] }] }));
    expect(screen.getByText('to approve')).toBeInTheDocument();
    expect(screen.getByText('to review')).toBeInTheDocument();
    // Work under way comes before a review, and an OK before work
    update({ busyState: { [deploy]: true, [retry]: true } });
    expect(screen.getByText('to approve')).toBeInTheDocument();
    expect(screen.queryByText('to review')).toBeNull();
    act(() => publishSignals({ approvals: [], tasks: [] }));
    expect(screen.queryByText('to approve')).toBeNull();
  });

  it('gives a cron row no step: it has no granular status to show', () => {
    const cron: Session = { sessionKey: 'agent:main:cron:daily', label: 'Daily digest' };
    renderList({
      sessions: [MAIN, cron],
      busyState: { [cron.sessionKey!]: true },
      agentStatus: { [cron.sessionKey!]: at({ status: 'THINKING', toolName: 'read', toolDescription: 'reading a.ts', toolSeq: 1 }) },
    });
    expect(screen.getByRole('img', { name: 'Running' })).toHaveAttribute('data-state', 'live');
    expect(openCard('Daily digest')).toHaveTextContent('NowRunning');
    expect(screen.queryByText(/reading a\.ts/)).toBeNull();
  });

  it('keeps every note as it was when the connection goes, with its clock standing still', () => {
    const asks = 'agent:main:subagent:asks';
    const props = {
      sessions: [{ ...MAIN, startedAt: Date.now() - 60_000, status: 'running' }, { sessionKey: asks, label: 'Compare' }],
      awaitingSessions: { [asks]: true },
    };
    const { update } = renderList(props);
    const cut = Date.now();
    update({}, cut);
    // The questions of a dropped connection go right after it, and nothing runs any more as far as anyone knows
    update({ awaitingSessions: {}, sessions: [MAIN, { sessionKey: asks, label: 'Compare' }] }, cut);
    expect(screen.getByText('asks you')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Not connected since 10:26This is how things were then. Nerve keeps trying.');
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(screen.getByText('1:00')).toBeInTheDocument();
    update({ awaitingSessions: {} }, null);
    expect(screen.queryByText('asks you')).toBeNull();
  });
});
