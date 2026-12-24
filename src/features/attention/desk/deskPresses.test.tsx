/** What a decision leaves on the Desk has buttons too, and they come up where another one was pressed a moment ago. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FRESH, watchPresses } from '@/lib/freshPress';
import { createDeferredActions, UNDO_WINDOW_MS } from '../deferredActions';
import { createComposer, createExpandedStore, createLaterMenuStore, TriageProvider, type Triage } from '../triage';
import type { AttentionItem } from '../types';
import { InDesk } from './InDesk';
import { FailedRow, SaidRow } from './SaidRow';
import { testEnv } from './testEnv';

const item = {
  key: 'approvals:a1:approval', source: 'approvals', sourceId: 'a1', kind: 'approval', section: 'decide', title: 'npm run deploy', ownerId: 'forge',
  detail: { command: 'npm run deploy' },
} as AttentionItem;

const undo = vi.fn();
const triage: Triage = {
  composer: createComposer(), laterMenu: createLaterMenuStore(), expanded: createExpandedStore(), register: () => () => {}, hintKey: null, hints: false, undo,
};
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }), { detail: 1 });
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  FRESH.ms = 800;
  undo.mockReset();
});
afterEach(() => {
  FRESH.ms = 0;
  vi.useRealTimers();
});

describe('a press on what a decision left', () => {
  it('takes nothing back and sends nothing when it was meant for what stood there before', async () => {
    const send = vi.fn(async () => {});
    const deferred = createDeferredActions({ send });
    let connected = true;
    deferred.setGate(() => connected);
    const ui = () => (
      <InDesk env={testEnv({ actions: { kanbanEnabled: true, onDone: vi.fn(), connected, deferred } })}>
        <TriageProvider value={triage}><div ref={watchPresses}><SaidRow entry={deferred.pendingOf(item.key)!} /></div></TriageProvider>
      </InDesk>
    );
    deferred.commit(item, 'allow-once');
    const { rerender } = render(ui());
    press('Undo');
    expect(undo).not.toHaveBeenCalled();
    await wait(900);
    press('Undo');
    expect(undo).toHaveBeenCalledTimes(1);

    connected = false;
    await wait(UNDO_WINDOW_MS);
    connected = true;
    rerender(ui());
    press('Send it');
    await wait(0);
    expect(send).not.toHaveBeenCalled();
    await wait(900);
    press('Send it');
    await wait(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not take away a failure nobody can have read', async () => {
    const onSeen = vi.fn();
    render(<InDesk><div ref={watchPresses}><FailedRow failure={{ key: 'k', item, action: 'allow-once', error: 'Could not allow: it was denied elsewhere.' }} onSeen={onSeen} /></div></InDesk>);
    press('Dismiss');
    expect(onSeen).not.toHaveBeenCalled();
    await wait(900);
    press('Dismiss');
    expect(onSeen).toHaveBeenCalledTimes(1);
  });
});
