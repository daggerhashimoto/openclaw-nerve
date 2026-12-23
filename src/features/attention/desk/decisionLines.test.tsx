/** The lines a decision leaves on the Desk, whatever becomes of it, and what stands beside one before it is made. */
import type { ReactNode } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeferredActions, UNDO_WINDOW_MS } from '../deferredActions';
import { createExpandedStore, createComposer, TriageProvider } from '../triage';
import type { AttentionItem, AttentionSources } from '../types';
import { GroupRow } from './GroupRow';
import { InDesk } from './InDesk';
import { ItemDetails } from './ItemDetails';
import { FailedRow, SaidRow } from './SaidRow';
import { testEnv } from './testEnv';
import { StillReading } from './UnderNeeds';

const item = (over: Partial<AttentionItem> = {}): AttentionItem => ({
  key: 'approvals:a1:approval', source: 'approvals', sourceId: 'a1', kind: 'approval', section: 'decide', title: 'npm run deploy', ownerId: 'forge',
  updatedAt: 0, priority: 'high', freshness: 'live', open: null, detail: { command: 'npm run deploy' }, ...over,
});

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('a decision while the line is down', () => {
  const desk = (up: boolean) => {
    const send = vi.fn(async () => {});
    const deferred = createDeferredActions({ send });
    let connected = up;
    deferred.setGate(() => connected);
    const ui = () => <InDesk env={testEnv({ actions: { kanbanEnabled: true, onDone: vi.fn(), connected, deferred } })}><SaidRow entry={deferred.pendingOf(item().key)!} /></InDesk>;
    return { send, deferred, ui, setLine: (next: boolean) => { connected = next; } };
  };

  it('claims nothing, waits for the line, and goes out with a press', async () => {
    const { send, deferred, ui, setLine } = desk(true);
    deferred.commit(item(), 'allow-once');
    const { rerender } = render(ui());
    expect(screen.getByTestId('attention-receipt')).toHaveTextContent('Allowed once. Forge can run npm run deploy.');

    setLine(false);
    rerender(ui());
    expect(screen.getByTestId('attention-receipt')).toHaveTextContent('Not sent yet, because the line is down. “Allow once” for npm run deploy is kept here.');
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
    rerender(ui());
    expect(screen.getByRole('button', { name: 'Send it' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled();

    setLine(true);
    rerender(ui());
    expect(screen.getByTestId('attention-receipt')).toHaveTextContent('Not sent, because the line was down.');
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send it' }));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('names the question whose answer is kept', async () => {
    const { deferred, ui } = desk(false);
    deferred.commit(item({ kind: 'ask', title: 'Which database?' }), 'answer-question');
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
    render(ui());
    expect(screen.getByTestId('attention-receipt')).toHaveTextContent('Not sent, because the line is down. Your answer to “Which database?” is kept here.');
  });
});

describe('a decision that did not go through', () => {
  it('says what failed and why, until somebody has seen it', () => {
    const onSeen = vi.fn();
    render(<InDesk><FailedRow failure={{ key: 'k', item: item(), action: 'allow-once', error: 'Could not allow: the command was denied elsewhere.' }} onSeen={onSeen} /></InDesk>);
    expect(screen.getByTestId('attention-failed')).toHaveTextContent('Could not allow “npm run deploy”. The command was denied elsewhere.');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onSeen).toHaveBeenCalledTimes(1);
  });
});

describe('a group', () => {
  it('counts only what still waits', () => {
    const items = ['a', 'b', 'c'].map((key) => item({ key, kind: 'review', source: 'tasks', sourceId: key, title: key }));
    const expanded = createExpandedStore();
    const triage = { composer: createComposer(), expanded, register: () => () => {}, hintKey: null, hints: false, undo: () => {} };
    const row = (open: number): ReactNode => (
      <InDesk>
        <TriageProvider value={triage}>
          <GroupRow fold={{ key: 'g', agentId: 'forge', kind: 'review', family: 'review', items } as never} open={open} inSight onToggle={vi.fn()} onReveal={vi.fn()} onAll={vi.fn()}>{null}</GroupRow>
        </TriageProvider>
      </InDesk>
    );
    const { rerender } = render(row(3));
    expect(screen.getByRole('button', { name: 'Approve 3' })).toBeInTheDocument();
    act(() => rerender(row(2)));
    expect(screen.getByRole('button', { name: 'Approve 2' })).toBeInTheDocument();
    expect(screen.getByTestId('attention-row-title')).toHaveTextContent('Forge has 2');
  });
});

describe('what stands beside a decision', () => {
  it('is the folder and the host of a command, with its warning as well', () => {
    const { rerender } = render(<InDesk><ItemDetails item={item({ detail: { command: 'npm run deploy', cwd: '~/projects/launch', host: 'devbox', warning: 'It replaces what is there.' } })} view={{ reason: '' }} now={0} /></InDesk>);
    expect(screen.getByTestId('attention-evidence')).toHaveTextContent('It replaces what is there.');
    expect(screen.getByTestId('attention-evidence')).toHaveTextContent('Runs in ~/projects/launch on devbox');
    rerender(<InDesk><ItemDetails item={item()} view={{ reason: '' }} now={0} /></InDesk>);
    expect(screen.getByTestId('attention-evidence')).not.toHaveTextContent('Runs');
  });

  it('is which source is still being read, near the list that is not complete yet', () => {
    const live = { state: 'live' as const };
    const sources: AttentionSources = { tasks: { state: 'loading' }, proposals: { state: 'loading' }, crons: live, sessions: live, approvals: live, asks: live };
    const { container, rerender } = render(<StillReading sources={sources} offline={false} lostSince={null} />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading tasks and proposals.');
    rerender(<StillReading sources={{ ...sources, tasks: live, proposals: live }} offline={false} lostSince={null} />);
    expect(container).toBeEmptyDOMElement();
  });
});
