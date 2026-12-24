import type React from 'react';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useEdgeSwipeToOpen } from './useEdgeSwipeToOpen';

interface Finger {
  identifier?: number;
  clientX: number;
  clientY: number;
  /** Every finger on the glass, when there are more than this one. */
  touches?: number[];
  target?: Element;
}

function touchEvent({ identifier = 1, clientX, clientY, touches = [identifier], target }: Finger) {
  return {
    changedTouches: [{ identifier, clientX, clientY }],
    touches: touches.map((id) => ({ identifier: id })),
    target: target ?? document.body,
    currentTarget: document.body,
  } as unknown as React.TouchEvent<HTMLDivElement>;
}

describe('useEdgeSwipeToOpen', () => {
  it('opens after a touch swipe that starts inside the left edge zone and crosses the threshold', () => {
    const onOpen = vi.fn();
    const { result } = renderHook(() => useEdgeSwipeToOpen({ enabled: true, onOpen }));

    act(() => {
      result.current.bind.onTouchStart(touchEvent({
        clientX: 12,
        clientY: 40,
      }));
    });

    act(() => {
      result.current.bind.onTouchMove(touchEvent({
        clientX: 92,
        clientY: 44,
      }));
    });

    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('does not open when the gesture starts away from the left edge', () => {
    const onOpen = vi.fn();
    const { result } = renderHook(() => useEdgeSwipeToOpen({ enabled: true, onOpen }));

    act(() => {
      result.current.bind.onTouchStart(touchEvent({
        clientX: 48,
        clientY: 40,
      }));
    });

    act(() => {
      result.current.bind.onTouchMove(touchEvent({
        clientX: 140,
        clientY: 44,
      }));
    });

    expect(onOpen).not.toHaveBeenCalled();
  });

  it('cancels the gesture when vertical drift exceeds tolerance', () => {
    const onOpen = vi.fn();
    const { result } = renderHook(() => useEdgeSwipeToOpen({ enabled: true, onOpen }));

    act(() => {
      result.current.bind.onTouchStart(touchEvent({
        clientX: 10,
        clientY: 20,
      }));
    });

    act(() => {
      result.current.bind.onTouchMove(touchEvent({
        clientX: 45,
        clientY: 72,
      }));
    });

    act(() => {
      result.current.bind.onTouchMove(touchEvent({
        clientX: 110,
        clientY: 74,
      }));
    });

    expect(onOpen).not.toHaveBeenCalled();
  });

  it('does not cancel an active swipe when a second touch starts', () => {
    const onOpen = vi.fn();
    const { result } = renderHook(() => useEdgeSwipeToOpen({ enabled: true, onOpen }));

    act(() => {
      result.current.bind.onTouchStart(touchEvent({
        identifier: 1,
        clientX: 10,
        clientY: 20,
      }));
    });

    act(() => {
      result.current.bind.onTouchStart(touchEvent({
        identifier: 2,
        touches: [1, 2],
        clientX: 12,
        clientY: 22,
      }));
    });

    act(() => {
      result.current.bind.onTouchMove(touchEvent({
        identifier: 1,
        clientX: 96,
        clientY: 24,
      }));
    });

    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('takes a new swipe when the end of the last touch never arrived', () => {
    const onOpen = vi.fn();
    const { result } = renderHook(() => useEdgeSwipeToOpen({ enabled: true, onOpen }));

    act(() => result.current.bind.onTouchStart(touchEvent({ identifier: 1, clientX: 10, clientY: 20 })));
    act(() => result.current.bind.onTouchStart(touchEvent({ identifier: 2, clientX: 10, clientY: 20 })));
    act(() => result.current.bind.onTouchMove(touchEvent({ identifier: 2, clientX: 96, clientY: 24 })));

    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('leaves the finger to something that can still scroll back, such as wide code', () => {
    const wide = document.createElement('pre');
    const target = document.createElement('code');
    wide.appendChild(target);
    wide.scrollLeft = 40;
    const onOpen = vi.fn();
    const { result } = renderHook(() => useEdgeSwipeToOpen({ enabled: true, onOpen }));

    act(() => result.current.bind.onTouchStart(touchEvent({ clientX: 10, clientY: 20, target })));
    act(() => result.current.bind.onTouchMove(touchEvent({ clientX: 96, clientY: 24, target })));
    expect(onOpen).not.toHaveBeenCalled();

    wide.scrollLeft = 0;
    act(() => result.current.bind.onTouchEnd(touchEvent({ clientX: 96, clientY: 24, target })));
    act(() => result.current.bind.onTouchStart(touchEvent({ clientX: 10, clientY: 20, target })));
    act(() => result.current.bind.onTouchMove(touchEvent({ clientX: 96, clientY: 24, target })));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('forgets an in-flight swipe when disabled, even if it is enabled again before the finger moves', () => {
    const onOpen = vi.fn();
    const { result, rerender } = renderHook(
      ({ enabled }) => useEdgeSwipeToOpen({ enabled, onOpen }),
      { initialProps: { enabled: true } },
    );

    act(() => {
      result.current.bind.onTouchStart(touchEvent({
        identifier: 7,
        clientX: 10,
        clientY: 20,
      }));
    });

    rerender({ enabled: false });
    rerender({ enabled: true });

    act(() => {
      result.current.bind.onTouchMove(touchEvent({
        identifier: 7,
        clientX: 100,
        clientY: 24,
      }));
    });

    expect(onOpen).not.toHaveBeenCalled();
  });

  it('never starts a swipe while disabled', () => {
    const onOpen = vi.fn();
    const { result } = renderHook(() => useEdgeSwipeToOpen({ enabled: false, onOpen }));

    act(() => {
      result.current.bind.onTouchStart(touchEvent({ clientX: 10, clientY: 20 }));
    });

    act(() => {
      result.current.bind.onTouchMove(touchEvent({ clientX: 120, clientY: 22 }));
    });

    expect(onOpen).not.toHaveBeenCalled();
  });

  it('forgets the swipe when the browser cancels the touch', () => {
    const onOpen = vi.fn();
    const { result } = renderHook(() => useEdgeSwipeToOpen({ enabled: true, onOpen }));

    act(() => {
      result.current.bind.onTouchStart(touchEvent({ clientX: 10, clientY: 20 }));
    });

    act(() => {
      result.current.bind.onTouchCancel(touchEvent({ clientX: 30, clientY: 40 }));
    });

    act(() => {
      result.current.bind.onTouchMove(touchEvent({ clientX: 120, clientY: 42 }));
    });

    expect(onOpen).not.toHaveBeenCalled();
  });

  it('does not open for a plain tap inside the edge strip', () => {
    const onOpen = vi.fn();
    const { result } = renderHook(() => useEdgeSwipeToOpen({ enabled: true, onOpen }));

    act(() => {
      result.current.bind.onTouchStart(touchEvent({ clientX: 8, clientY: 200 }));
    });

    act(() => {
      result.current.bind.onTouchEnd(touchEvent({ clientX: 8, clientY: 200 }));
    });

    expect(onOpen).not.toHaveBeenCalled();
  });

  describe('while a modal is open over the app', () => {
    const modals: Array<[string, () => HTMLElement]> = [
      ['a dialog (settings drawer, image viewer, Radix dialogs)', () => {
        const el = document.createElement('div');
        el.setAttribute('role', 'dialog');
        el.setAttribute('aria-modal', 'true');
        return el;
      }],
      ['an alert dialog (confirm dialogs)', () => {
        const el = document.createElement('div');
        el.setAttribute('role', 'alertdialog');
        return el;
      }],
      ['a native open dialog element', () => {
        const el = document.createElement('dialog');
        el.setAttribute('open', '');
        return el;
      }],
    ];

    it.each(modals)('does not start a swipe over %s', (_label, createModal) => {
      const modal = createModal();
      document.body.appendChild(modal);

      try {
        const onOpen = vi.fn();
        const { result } = renderHook(() => useEdgeSwipeToOpen({ enabled: true, onOpen }));

        act(() => {
          result.current.bind.onTouchStart(touchEvent({ clientX: 8, clientY: 200 }));
        });
        act(() => {
          result.current.bind.onTouchMove(touchEvent({ clientX: 120, clientY: 204 }));
        });

        expect(onOpen).not.toHaveBeenCalled();
      } finally {
        modal.remove();
      }
    });

    it('swipes again as soon as the modal is gone', () => {
      const modal = document.createElement('div');
      modal.setAttribute('role', 'dialog');
      document.body.appendChild(modal);
      modal.remove();

      const onOpen = vi.fn();
      const { result } = renderHook(() => useEdgeSwipeToOpen({ enabled: true, onOpen }));

      act(() => {
        result.current.bind.onTouchStart(touchEvent({ clientX: 8, clientY: 200 }));
      });
      act(() => {
        result.current.bind.onTouchMove(touchEvent({ clientX: 120, clientY: 204 }));
      });

      expect(onOpen).toHaveBeenCalledTimes(1);
    });
  });
});
