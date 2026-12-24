import { useMemo, useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ParkedItem } from '../buildBoard';
import { DISMISS_STAMP } from '../later';
import { createComposer, createLaterMenuStore, TriageProvider, type Triage } from '../triage';
import type { AttentionItem } from '../types';
import { LaterFold } from './LaterFold';
import { DismissWord, LaterMenu, type LaterControl } from './LaterMenu';

const NOW = new Date('2026-12-01T09:00:00Z').getTime();
const KEY = 'tasks:r1:review';

function OnTheDesk({ control, hints = false }: { control: Partial<LaterControl>; hints?: boolean }) {
  const [laterMenu] = useState(createLaterMenuStore);
  const triage = useMemo<Triage>(() => ({
    composer: createComposer(), laterMenu, register: () => () => {}, hintKey: hints ? KEY : null, hints, undo: () => {},
  }), [laterMenu, hints]);
  const full: LaterControl = { itemKey: KEY, setOpen: (open) => laterMenu.setOpen(KEY, open), now: NOW, ...control };
  return (
    <TriageProvider value={triage}>
      <div data-nav-key={KEY}>
        <button type="button" data-nav-head="">The row</button>
        <LaterMenu control={full} />
        <DismissWord control={full} />
      </div>
    </TriageProvider>
  );
}

describe('Later', () => {
  it('opens to its times, picks one, and gives the focus back when it is closed', () => {
    const choose = vi.fn();
    render(<OnTheDesk control={{ choose }} />);
    const later = screen.getByRole('button', { name: 'Later' });
    fireEvent.keyDown(later, { key: 'Enter' });
    const items = screen.getAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringMatching(/^In 1 hour/), expect.stringMatching(/^This evening/), expect.stringMatching(/^Tomorrow/), 'When it changes',
    ]);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.keyDown(later, { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: /Tomorrow/ }));
    expect(choose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('gives the focus to the row when it is closed, as the word it hangs on is gone by then', async () => {
    render(<OnTheDesk control={{ choose: vi.fn() }} />);
    fireEvent.keyDown(screen.getByRole('button', { name: /Later/ }), { key: 'Enter' });
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'The row' })).toHaveFocus());
  });

  it('shows Dismiss beside it only where the item can be dismissed, and runs it without opening the menu', () => {
    const dismiss = vi.fn();
    const { rerender } = render(<OnTheDesk control={{ choose: vi.fn() }} />);
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
    rerender(<OnTheDesk control={{ choose: vi.fn(), dismiss }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('is not offered where there is nothing to set aside, such as what has finished', () => {
    render(<OnTheDesk control={{ dismiss: vi.fn(), dismissLabel: 'Mark seen', dismissAriaLabel: 'Mark Nightly backup seen' }} />);
    expect(screen.queryByRole('button', { name: 'Later' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Mark Nightly backup seen' })).toHaveTextContent('Mark seen');
  });

  it('shows its keys while the keyboard is on the item', () => {
    render(<OnTheDesk hints control={{ choose: vi.fn(), dismiss: vi.fn() }} />);
    act(() => {});
    expect(screen.getByRole('button', { name: /^Later/ })).toHaveTextContent('h');
    expect(screen.getByRole('button', { name: /^Dismiss/ })).toHaveTextContent('e');
  });
});

describe('what was set aside', () => {
  const itemOf = (id: string): AttentionItem => ({
    key: `tasks:${id}:review`, source: 'tasks', sourceId: id, kind: 'review', section: 'decide', title: `Item ${id}`, updatedAt: NOW - 60_000,
    priority: 'normal', freshness: 'live', open: { type: 'task', id }, detail: {},
  });
  const later = (id: string): ParkedItem => ({
    item: itemOf(id), entry: { key: `tasks:${id}:review`, wake: 'time', until: NOW + 3_600_000, parkedAt: NOW - 300_000 }, lane: 'waiting',
  });
  const dismissed = (id: string): ParkedItem => ({
    item: itemOf(id), entry: { key: `tasks:${id}:review`, wake: 'change', stamp: DISMISS_STAMP, parkedAt: NOW - 600_000 }, lane: 'waiting',
  });

  it('counts Later and Dismissed apart, and is not there when there is neither', () => {
    const { rerender, container } = render(<LaterFold items={[later('p1'), dismissed('d1'), dismissed('d2'), dismissed('d3')]} now={NOW} onBringBack={vi.fn()} />);
    expect(screen.getByRole('button')).toHaveTextContent('Later, 1 · Dismissed, 3');
    rerender(<LaterFold items={[later('p1')]} now={NOW} onBringBack={vi.fn()} />);
    expect(screen.getByRole('button')).toHaveTextContent(/^Later, 1$/);
    rerender(<LaterFold items={[dismissed('d1'), dismissed('d2')]} now={NOW} onBringBack={vi.fn()} />);
    expect(screen.getByRole('button')).toHaveTextContent(/^Dismissed, 2$/);
    rerender(<LaterFold items={[]} now={NOW} onBringBack={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('says of a chat what it asks, and brings either back', () => {
    const ask: AttentionItem = {
      ...itemOf('q1'), key: 'asks:agent:gizmo:main', source: 'asks', kind: 'ask', title: 'Gizmo',
      detail: { ask: 'Tag it tonight or tomorrow?', sessionKey: 'agent:gizmo:main' },
    };
    const bringBack = vi.fn();
    render(<LaterFold items={[{ ...dismissed('q1'), item: ask }, dismissed('r1')]} now={NOW} onBringBack={bringBack} />);
    fireEvent.click(screen.getByRole('button', { name: /Dismissed/ }));
    const lines = screen.getAllByTestId('later-line');
    expect(lines[0]).toHaveTextContent('Gizmo: Tag it tonight or tomorrow?');
    expect(lines[1]).toHaveTextContent('Item r1');
    expect(lines[1]).not.toHaveTextContent(':');
    fireEvent.click(screen.getByRole('button', { name: 'Bring back Item r1' }));
    expect(bringBack).toHaveBeenCalledWith('tasks:r1:review');
  });
});
