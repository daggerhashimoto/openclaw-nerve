import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { BackNavigationContext } from '@/pwa/backNavigationContext';
import type { BackHandler, BackNavigator } from '@/pwa/backNavigation';
import { DISMISS_STAMP } from './later';
import type { ParkedItem } from './buildBoard';
import type { AttentionItem } from './types';
import { LaterGroup, LaterMenu } from './LaterMenu';

function createRecordingNavigator() {
  const handlers: BackHandler[] = [];
  const navigator: BackNavigator = {
    attach: () => {},
    detach: () => {},
    register(onBack) {
      handlers.push(onBack);
      return () => {
        const index = handlers.indexOf(onBack);
        if (index >= 0) handlers.splice(index, 1);
      };
    },
    handlerCount: () => handlers.length,
  };
  const pressBack = () => {
    act(() => {
      handlers[handlers.length - 1]?.();
    });
  };
  return { navigator, pressBack };
}

const NOW = new Date('2026-12-01T09:00:00Z').getTime();
const choose = vi.fn();

function Harness() {
  const [open, setOpen] = useState(false);
  return <LaterMenu control={{ open, setOpen, choose, now: NOW }} compact={false} />;
}

describe('LaterMenu hardware back', () => {
  it('closes the menu and gives focus back to the Later button, as Escape does', () => {
    const { navigator, pressBack } = createRecordingNavigator();
    render(
      <BackNavigationContext.Provider value={navigator}>
        <Harness />
      </BackNavigationContext.Provider>,
    );

    const later = screen.getByRole('button', { name: /Later/ });
    fireEvent.click(later);
    expect(screen.getByTestId('later-menu')).toBeInTheDocument();
    expect(navigator.handlerCount()).toBe(1);
    // Focus is inside the menu, not on the button.
    act(() => screen.getAllByRole('menuitem')[0]?.focus());
    expect(document.activeElement).not.toBe(later);

    pressBack();

    expect(screen.queryByTestId('later-menu')).not.toBeInTheDocument();
    expect(navigator.handlerCount()).toBe(0);
    expect(document.activeElement).toBe(later);
  });
});

describe('LaterMenu Dismiss', () => {
  it('shows Dismiss beside Later only where the item has it, and runs it without opening the menu', () => {
    const dismiss = vi.fn();
    const setOpen = vi.fn();
    const { rerender } = render(<LaterMenu control={{ open: false, setOpen, choose, now: NOW }} compact={false} />);
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();

    rerender(<LaterMenu control={{ open: false, setOpen, choose, now: NOW, dismiss }} compact={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(setOpen).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('LaterGroup count separation (F19)', () => {
  const itemOf = (id: string): AttentionItem => ({
    key: `tasks:${id}:review`,
    source: 'tasks',
    sourceId: id,
    kind: 'review',
    section: 'decide',
    title: `Item ${id}`,
    updatedAt: NOW - 60_000,
    priority: 'normal',
    freshness: 'live',
    open: { type: 'task', id },
    detail: {},
  });

  it('distinguishes parked Later items from Dismissed items when both are present (F19)', () => {
    const parkedItems: ParkedItem[] = [
      {
        item: itemOf('p1'),
        entry: { key: 'tasks:p1:review', wake: 'time', until: NOW + 3_600_000, parkedAt: NOW - 300_000 },
        lane: 'waiting',
      },
      {
        item: itemOf('d1'),
        entry: { key: 'tasks:d1:review', wake: 'change', stamp: DISMISS_STAMP, parkedAt: NOW - 600_000 },
        lane: 'waiting',
      },
      {
        item: itemOf('d2'),
        entry: { key: 'tasks:d2:review', wake: 'change', stamp: DISMISS_STAMP, parkedAt: NOW - 660_000 },
        lane: 'waiting',
      },
      {
        item: itemOf('d3'),
        entry: { key: 'tasks:d3:review', wake: 'change', stamp: DISMISS_STAMP, parkedAt: NOW - 720_000 },
        lane: 'waiting',
      },
    ];
    const { rerender } = render(<LaterGroup items={parkedItems} now={NOW} compact={false} onBringBack={vi.fn()} />);
    const btn = screen.getByRole('button');
    expect(btn.textContent).not.toMatch(/^Later\s*\(4\)$/);
    expect(btn).toHaveTextContent('Later (1) · Dismissed (3)');

    rerender(<LaterGroup items={[parkedItems[0]]} now={NOW} compact={false} onBringBack={vi.fn()} />);
    expect(screen.getByRole('button')).toHaveTextContent('Later (1)');

    rerender(<LaterGroup items={parkedItems.slice(1)} now={NOW} compact={false} onBringBack={vi.fn()} />);
    expect(screen.getByRole('button')).toHaveTextContent('Dismissed (3)');
  });

  it('a parked chat question shows its question after the agent name; other kinds keep their title', () => {
    const ask: AttentionItem = {
      ...itemOf('q1'),
      key: 'asks:agent:gizmo:main',
      source: 'asks',
      kind: 'ask',
      title: 'Gizmo',
      detail: { ask: 'Tag v1.7.0 tonight or tomorrow?', sessionKey: 'agent:gizmo:main' },
    };
    const parkedItems: ParkedItem[] = [
      { item: ask, entry: { key: ask.key, wake: 'change', stamp: DISMISS_STAMP, parkedAt: NOW - 60_000 }, lane: 'waiting' },
      { item: itemOf('r1'), entry: { key: 'tasks:r1:review', wake: 'change', stamp: DISMISS_STAMP, parkedAt: NOW - 60_000 }, lane: 'waiting' },
    ];
    render(<LaterGroup items={parkedItems} now={NOW} compact={false} onBringBack={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Dismissed/ }));
    const lines = screen.getAllByTestId('later-line');
    expect(lines[0]).toHaveTextContent('Gizmo · Tag v1.7.0 tonight or tomorrow?');
    expect(lines[1]).toHaveTextContent('Item r1');
    expect(lines[1]).not.toHaveTextContent('·');
  });
});

describe('LaterMenu phone sheet clearance above docked AskBox (D-33 / UX-17a)', () => {
  it('uses a bottom offset >= 6.5rem (never +5.5rem) and clears a measured docked AskBox', () => {
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    const dock = document.createElement('div');
    dock.dataset.testid = 'attention-ask-dock';
    dock.getBoundingClientRect = () =>
      ({
        top: 710,
        bottom: 816,
        left: 0,
        right: 390,
        width: 390,
        height: 106,
        x: 0,
        y: 710,
        toJSON: () => ({}),
      }) as DOMRect;
    document.body.appendChild(dock);

    try {
      render(
        <LaterMenu
          control={{ open: true, setOpen: vi.fn(), choose, now: NOW }}
          compact={true}
        />,
      );
      const menu = screen.getByTestId('later-menu');
      expect(menu.className).not.toContain('+5.5rem');
      expect(menu.className).toMatch(/\+(6\.[5-9]|[7-9](\.\d+)?)rem/);
      // Measured clearance: 844 - 710 = 134px + >= 8px gap => >= 142px
      expect(menu.style.bottom).toMatch(/14\dpx/);
    } finally {
      dock.remove();
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight });
    }
  });
});
