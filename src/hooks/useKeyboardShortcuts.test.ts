/** Tests for useKeyboardShortcuts hook. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';

function fireKey(opts: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  target?: HTMLElement;
}) {
  const event = new KeyboardEvent('keydown', {
    key: opts.key,
    metaKey: opts.metaKey || false,
    ctrlKey: opts.ctrlKey || false,
    shiftKey: opts.shiftKey || false,
    altKey: opts.altKey || false,
    bubbles: true,
    cancelable: true,
  });
  // Override target for testing focus context
  if (opts.target) {
    Object.defineProperty(event, 'target', { value: opts.target });
  }
  window.dispatchEvent(event);
}

describe('useKeyboardShortcuts', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fires handler on matching key press', () => {
    const handler = vi.fn();
    renderHook(() => useKeyboardShortcuts([
      { key: 'k', meta: true, handler },
    ]));

    fireKey({ key: 'k', metaKey: true });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('leaves Escape to a field that closes itself on it, and still fires it elsewhere', () => {
    const handler = vi.fn();
    renderHook(() => useKeyboardShortcuts([
      { key: 'Escape', handler, skipInEditor: true },
    ]));
    const field = document.createElement('form');
    field.setAttribute('data-owns-escape', '');
    const input = document.createElement('textarea');
    field.appendChild(input);
    document.body.appendChild(field);

    fireKey({ key: 'Escape', target: input });
    expect(handler).not.toHaveBeenCalled();
    fireKey({ key: 'Escape', target: document.body });
    expect(handler).toHaveBeenCalledTimes(1);
    field.remove();
  });

  it('does not fire on non-matching key', () => {
    const handler = vi.fn();
    renderHook(() => useKeyboardShortcuts([
      { key: 'k', meta: true, handler },
    ]));

    fireKey({ key: 'j', metaKey: true });
    expect(handler).not.toHaveBeenCalled();
  });

  it('ignores synthetic keyboard events whose key is not a string', () => {
    const handler = vi.fn();
    renderHook(() => useKeyboardShortcuts([
      { key: 'k', meta: true, handler },
    ]));

    const event = new KeyboardEvent('keydown', { metaKey: true, bubbles: true, cancelable: true });
    Object.defineProperty(event, 'key', { value: undefined });

    expect(() => window.dispatchEvent(event)).not.toThrow();
    expect(handler).not.toHaveBeenCalled();
  });

  it('supports Ctrl as meta on non-Mac', () => {
    const handler = vi.fn();
    renderHook(() => useKeyboardShortcuts([
      { key: 'k', meta: true, handler },
    ]));

    fireKey({ key: 'k', ctrlKey: true });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('matches shift modifier', () => {
    const handler = vi.fn();
    renderHook(() => useKeyboardShortcuts([
      { key: 'p', meta: true, shift: true, handler },
    ]));

    // Without shift — should not fire
    fireKey({ key: 'p', metaKey: true });
    expect(handler).not.toHaveBeenCalled();

    // With shift — should fire
    fireKey({ key: 'p', metaKey: true, shiftKey: true });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('matches alt modifier', () => {
    const handler = vi.fn();
    renderHook(() => useKeyboardShortcuts([
      { key: 'n', alt: true, handler },
    ]));

    fireKey({ key: 'n', altKey: true });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('handles multiple shortcuts', () => {
    const handler1 = vi.fn();
    const handler2 = vi.fn();
    renderHook(() => useKeyboardShortcuts([
      { key: 'k', meta: true, handler: handler1 },
      { key: 'j', meta: true, handler: handler2 },
    ]));

    fireKey({ key: 'k', metaKey: true });
    expect(handler1).toHaveBeenCalledTimes(1);
    expect(handler2).not.toHaveBeenCalled();

    fireKey({ key: 'j', metaKey: true });
    expect(handler2).toHaveBeenCalledTimes(1);
  });

  it('is case insensitive for key matching', () => {
    const handler = vi.fn();
    renderHook(() => useKeyboardShortcuts([
      { key: 'K', meta: true, handler },
    ]));

    fireKey({ key: 'k', metaKey: true });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('leaves the key to the page when a shortcut\'s when check says no', () => {
    const handler = vi.fn();
    let applies = false;
    renderHook(() => useKeyboardShortcuts([
      { key: 'ArrowDown', meta: true, when: () => applies, handler },
    ]));

    const refused = new KeyboardEvent('keydown', { key: 'ArrowDown', metaKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(refused);
    expect(handler).not.toHaveBeenCalled();
    expect(refused.defaultPrevented).toBe(false);

    applies = true;
    const taken = new KeyboardEvent('keydown', { key: 'ArrowDown', metaKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(taken);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(taken.defaultPrevented).toBe(true);
  });

  it('skips global shortcuts when input is focused', () => {
    const handler = vi.fn();
    renderHook(() => useKeyboardShortcuts([
      { key: 'k', meta: true, handler, global: true },
    ]));

    const input = document.createElement('input');
    document.body.appendChild(input);
    try {
      fireKey({ key: 'k', metaKey: true, target: input });
      expect(handler).not.toHaveBeenCalled();
    } finally {
      document.body.removeChild(input);
    }
  });

  it('cleans up event listener on unmount', () => {
    const handler = vi.fn();
    const { unmount } = renderHook(() => useKeyboardShortcuts([
      { key: 'k', meta: true, handler },
    ]));

    unmount();
    fireKey({ key: 'k', metaKey: true });
    expect(handler).not.toHaveBeenCalled();
  });

  it('leaves every key to an input method while a word is being composed', () => {
    const handler = vi.fn();
    renderHook(() => useKeyboardShortcuts([
      { key: 'Escape', handler, yieldToSurfaces: true },
      { key: 'k', meta: true, handler },
    ]));
    const composing = (key: string, init: KeyboardEventInit = {}) => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, isComposing: true, ...init }));
    };
    composing('Escape');
    composing('k', { metaKey: true });
    expect(handler).not.toHaveBeenCalled();
    fireKey({ key: 'Escape', target: document.body });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('leaves Escape to a surface that owns it, such as the question dock', () => {
    const handler = vi.fn();
    renderHook(() => useKeyboardShortcuts([{ key: 'Escape', handler, skipInEditor: true }]));
    const dock = document.createElement('section');
    dock.setAttribute('data-owns-escape', '');
    const option = document.createElement('button');
    dock.appendChild(option);
    document.body.appendChild(dock);
    fireKey({ key: 'Escape', target: option });
    expect(handler).not.toHaveBeenCalled();
    fireKey({ key: 'Escape', target: document.body });
    expect(handler).toHaveBeenCalledTimes(1);
    dock.remove();
  });

  describe('a shortcut that yields to the page (Escape)', () => {
    /** A real keydown from an element in the page, so it travels through the document like a key press. */
    function pressOn(target: HTMLElement, key = 'Escape', init: KeyboardEventInit = {}) {
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
    }

    it('lets a dialog that closes on Escape hear it, and stands down when the dialog used it', () => {
      const handler = vi.fn();
      renderHook(() => useKeyboardShortcuts([{ key: 'Escape', handler, skipInEditor: true, yieldToSurfaces: true }]));
      const closeDialog = vi.fn((event: KeyboardEvent) => event.preventDefault());
      document.addEventListener('keydown', closeDialog);
      const button = document.createElement('button');
      document.body.appendChild(button);
      try {
        pressOn(button);
        expect(closeDialog).toHaveBeenCalledTimes(1);
        expect(handler).not.toHaveBeenCalled();
      } finally {
        document.removeEventListener('keydown', closeDialog);
        button.remove();
      }
    });

    it('stands down when a menu stops the key on its way up', () => {
      const handler = vi.fn();
      renderHook(() => useKeyboardShortcuts([{ key: 'Escape', handler, yieldToSurfaces: true }]));
      const menu = document.createElement('div');
      menu.addEventListener('keydown', (event) => event.stopPropagation());
      const item = document.createElement('button');
      menu.appendChild(item);
      document.body.appendChild(menu);
      try {
        pressOn(item);
        expect(handler).not.toHaveBeenCalled();
      } finally {
        menu.remove();
      }
    });

    it('runs when nothing on the page used the key', () => {
      const handler = vi.fn();
      renderHook(() => useKeyboardShortcuts([{ key: 'Escape', handler, yieldToSurfaces: true }]));
      const listener = vi.fn();
      document.addEventListener('keydown', listener);
      const composer = document.createElement('textarea');
      document.body.appendChild(composer);
      try {
        pressOn(composer);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(handler).toHaveBeenCalledTimes(1);
      } finally {
        document.removeEventListener('keydown', listener);
        composer.remove();
      }
    });

    it('leaves the other shortcuts first in line', () => {
      const palette = vi.fn();
      renderHook(() => useKeyboardShortcuts([
        { key: 'k', meta: true, handler: palette },
        { key: 'Escape', handler: vi.fn(), yieldToSurfaces: true },
      ]));
      const field = document.createElement('div');
      field.addEventListener('keydown', (event) => event.stopPropagation());
      const input = document.createElement('input');
      field.appendChild(input);
      document.body.appendChild(field);
      try {
        pressOn(input, 'k', { metaKey: true });
        expect(palette).toHaveBeenCalledTimes(1);
      } finally {
        field.remove();
      }
    });
  });

  it('still runs other shortcuts from inside a surface that owns Escape', () => {
    const search = vi.fn();
    renderHook(() => useKeyboardShortcuts([{ key: 'f', meta: true, handler: search, skipInEditor: true }]));
    const dock = document.createElement('section');
    dock.setAttribute('data-owns-escape', '');
    const option = document.createElement('button');
    dock.appendChild(option);
    document.body.appendChild(dock);
    fireKey({ key: 'f', metaKey: true, target: option });
    expect(search).toHaveBeenCalledTimes(1);
    dock.remove();
  });
});
