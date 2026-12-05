import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { BackNavigationContext } from '@/pwa/backNavigationContext';
import type { BackHandler, BackNavigator } from '@/pwa/backNavigation';
import { LaterMenu } from './LaterMenu';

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
