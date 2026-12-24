import type { ComponentProps } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createComposer, createExpandedStore, createLaterMenuStore, TriageProvider, type ItemCommand, type Triage } from '../triage';
import type { AttentionItem } from '../types';
import { InDesk } from './InDesk';
import { ItemRow } from './ItemRow';
import { testEnv } from './testEnv';

// How wide the lines are is what these tests are about; what is on screen is not
vi.mock('@/lib/onScreen', async () => ({
  ...await vi.importActual<object>('@/lib/onScreen'),
  onceOnScreen: (_: Element, seen: () => void) => {
    if (eyes.on) seen();
    return () => {};
  },
}));
const eyes = vi.hoisted(() => ({ on: true }));
/** What the board's keys do on the row. */
let press: ((command: ItemCommand) => boolean) | undefined;

const NOW = Date.UTC(2026, 11, 7, 14, 30);
const command = (text: string, warning?: string): AttentionItem => ({
  key: 'approvals:a1:approval', source: 'approvals', sourceId: 'a1', kind: 'approval', section: 'decide', title: text.split('\n')[0], ownerId: 'forge',
  updatedAt: NOW - 60_000, priority: 'high', freshness: 'live', open: { type: 'session', key: 'agent:forge:main' },
  detail: { command: text, sessionKey: 'agent:forge:main', decisions: ['allow-once', 'deny'], ...(warning ? { warning } : {}) },
});

function OneRow({ item, onSight, choose }: { item: AttentionItem; onSight?: ComponentProps<typeof ItemRow>['onSight']; choose?: () => void }) {
  const [expanded] = useState(createExpandedStore);
  const [laterMenu] = useState(createLaterMenuStore);
  const later = choose && { itemKey: item.key, setOpen: (open: boolean) => laterMenu.setOpen(item.key, open), choose, now: NOW };
  const [triage] = useState<Triage>(() => ({ composer: createComposer(), laterMenu, expanded, register: (_, handler) => {
    press = handler;
    return () => {};
  }, hintKey: null, hints: false, undo: () => {} }));
  return (
    <InDesk env={testEnv()}>
      <TriageProvider value={triage}>
        <ItemRow item={item} view={{ reason: '', isNew: false }} now={NOW} onToggle={(one) => expanded.toggle(one.key)} onSight={onSight} later={later} />
      </TriageProvider>
    </InDesk>
  );
}

/** Every line is `words` wide, on a row that has room for `room`. */
function widths(words: number, room: number) {
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function scrollWidth(this: HTMLElement) { return this.dataset.testid === 'attention-row-text' ? words : 0; });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function clientWidth(this: HTMLElement) { return this.dataset.testid === 'attention-row-text' ? room : 0; });
}

const allow = () => screen.queryByRole('button', { name: 'Allow once' });
const mainWord = () => screen.getByTestId('attention-row-main').textContent;

beforeEach(() => {
  eyes.on = true;
  vi.stubGlobal('ResizeObserver', undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a command in a row', () => {
  it('can be allowed from there while all of it is in view', () => {
    widths(300, 400);
    const onSight = vi.fn();
    render(<OneRow item={command('npm test')} onSight={onSight} />);
    expect(allow()).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument();
    expect(onSight).toHaveBeenLastCalledWith('approvals:a1:approval', 'read');
  });

  it('is only opened when the row cuts it off, or its warning', () => {
    widths(500, 400);
    const onSight = vi.fn();
    const { unmount } = render(<OneRow item={command('npm run deploy', 'It replaces what is there')} onSight={onSight} />);
    expect(allow()).toBeNull();
    expect(mainWord()).toBe('Open');
    expect(onSight).toHaveBeenLastCalledWith('approvals:a1:approval', 'cut');
    unmount();
    widths(300, 400);
    render(<OneRow item={command('npm run deploy', 'It replaces what is there')} />);
    expect(allow()).toBeEnabled();
  });

  it('of several lines never can be from the row, however short its first line', () => {
    widths(100, 400);
    render(<OneRow item={command('ls\nrm -rf build')} />);
    expect(mainWord()).toBe('Open');
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    // Nothing is cut off in the open row here, so its end was seen
    expect(screen.getByTestId('attention-row-detail')).toHaveTextContent('rm -rf build');
    expect(allow()).toBeInTheDocument();
  });

  it('cannot be allowed by its key before it was read to its end: the key leads to the command', () => {
    eyes.on = false;
    widths(100, 400);
    const onSight = vi.fn();
    render(<OneRow item={command('ls\nrm -rf build')} onSight={onSight} />);
    act(() => { press?.('primary'); });
    expect(screen.getByTestId('attention-row-detail')).toBeInTheDocument();
    act(() => { press?.('primary'); });
    expect(screen.getByLabelText('Command')).toHaveFocus();
    expect(allow()).toHaveAttribute('aria-disabled', 'true');
    expect(onSight).toHaveBeenLastCalledWith('approvals:a1:approval', 'whole');
  });
});

describe('Later in a row', () => {
  it.each([['with a pointer', false], ['without one', true]])('has its one menu in the closed and in the open row, %s', (_, noPointer) => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: noPointer && query === '(hover: none)', addEventListener: () => {}, removeEventListener: () => {} }));
    const choose = vi.fn();
    render(<OneRow item={command('npm test')} choose={choose} />);
    const open = () => fireEvent.keyDown(screen.getByRole('button', { name: 'Later' }), { key: 'Enter' });
    open();
    expect(screen.getAllByRole('menuitem')).toHaveLength(4);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    fireEvent.click(screen.getByTestId('attention-row'));
    expect(screen.getByTestId('attention-row-detail').contains(screen.getByRole('button', { name: 'Later' }))).toBe(noPointer);
    open();
    expect(screen.getAllByRole('menuitem')).toHaveLength(4);
    fireEvent.click(screen.getByRole('menuitem', { name: /In 1 hour/ }));
    expect(choose).toHaveBeenCalledTimes(1);
  });
});
