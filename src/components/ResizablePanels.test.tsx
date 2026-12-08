import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ResizablePanels } from './ResizablePanels';

describe('ResizablePanels', () => {
  it('keeps the divider interactive when right pane width is fixed', () => {
    const onResize = vi.fn();
    const onRightWidthChange = vi.fn();

    render(
      <ResizablePanels
        left={<div>left</div>}
        right={<div>right</div>}
        leftPercent={55}
        onResize={onResize}
        rightWidthPx={320}
        onRightWidthChange={onRightWidthChange}
      />,
    );

    const container = screen.getByText('left').parentElement?.parentElement as HTMLDivElement;
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 1000,
      bottom: 600,
      width: 1000,
      height: 600,
      toJSON: () => ({}),
    });

    const separator = screen.getByRole('separator', { name: 'Resize panels' });
    fireEvent.mouseDown(separator, { clientX: 680 });
    fireEvent.mouseMove(window, { clientX: 700 });
    fireEvent.mouseUp(window);

    expect(onRightWidthChange).toHaveBeenCalledWith(300);
    expect(onResize).toHaveBeenCalledWith(70);
  });

  it('supports keyboard resizing via ArrowLeft, ArrowRight, Home, and End', () => {
    const onResize = vi.fn();

    render(
      <ResizablePanels
        left={<div>left</div>}
        right={<div>right</div>}
        leftPercent={55}
        minLeftPercent={30}
        maxLeftPercent={85}
        onResize={onResize}
      />,
    );

    const separator = screen.getByRole('separator', { name: 'Resize panels' });
    expect(separator).toHaveAttribute('tabindex', '0');
    expect(separator).toHaveAttribute('aria-valuenow', '55');

    fireEvent.keyDown(separator, { key: 'ArrowLeft' });
    expect(onResize).toHaveBeenLastCalledWith(53);
    expect(separator).toHaveAttribute('aria-valuenow', '53');

    fireEvent.keyDown(separator, { key: 'ArrowRight', shiftKey: true });
    expect(onResize).toHaveBeenLastCalledWith(58);

    fireEvent.keyDown(separator, { key: 'Home' });
    expect(onResize).toHaveBeenLastCalledWith(30);

    fireEvent.keyDown(separator, { key: 'End' });
    expect(onResize).toHaveBeenLastCalledWith(85);
  });

  it('steps arrow keys from the displayed split when the right pane width is fixed', () => {
    const onResize = vi.fn();
    const onRightWidthChange = vi.fn();

    // 1000px wide with a 320px right pane shows a 68% split, while the stored percentage is 55.
    render(
      <ResizablePanels
        left={<div>left</div>}
        right={<div>right</div>}
        leftPercent={55}
        minLeftPercent={30}
        maxLeftPercent={85}
        onResize={onResize}
        rightWidthPx={320}
        onRightWidthChange={onRightWidthChange}
      />,
    );

    const container = screen.getByText('left').parentElement?.parentElement as HTMLDivElement;
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 1000,
      bottom: 600,
      width: 1000,
      height: 600,
      toJSON: () => ({}),
    });
    const rightPane = screen.getByText('right').parentElement as HTMLDivElement;
    const separator = screen.getByRole('separator', { name: 'Resize panels' });
    const lastRightWidth = () => onRightWidthChange.mock.lastCall?.[0] as number;
    const lastPercent = () => onResize.mock.lastCall?.[0] as number;

    // ArrowRight moves the divider right: the fixed right pane shrinks from 320px.
    fireEvent.keyDown(separator, { key: 'ArrowRight' });
    expect(lastPercent()).toBeCloseTo(70);
    expect(lastRightWidth()).toBeCloseTo(300);
    expect(parseFloat(rightPane.style.width)).toBeCloseTo(300);

    // ArrowLeft moves it back left from where it now is.
    fireEvent.keyDown(separator, { key: 'ArrowLeft', shiftKey: true });
    expect(lastPercent()).toBeCloseTo(65);
    expect(lastRightWidth()).toBeCloseTo(350);
    expect(parseFloat(rightPane.style.width)).toBeCloseTo(350);

    // Home and End stay absolute.
    fireEvent.keyDown(separator, { key: 'Home' });
    expect(lastPercent()).toBe(30);
    expect(lastRightWidth()).toBeCloseTo(700);
    fireEvent.keyDown(separator, { key: 'End' });
    expect(lastPercent()).toBe(85);
    expect(lastRightWidth()).toBeCloseTo(150);
  });

  it('ignores drag updates when container width is zero and restores body styles on unmount mid-drag', () => {
    const onResize = vi.fn();

    const { unmount } = render(
      <ResizablePanels
        left={<div>left</div>}
        right={<div>right</div>}
        leftPercent={55}
        onResize={onResize}
      />,
    );

    const container = screen.getByText('left').parentElement?.parentElement as HTMLDivElement;
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      width: 0,
      height: 0,
      toJSON: () => ({}),
    });

    const separator = screen.getByRole('separator', { name: 'Resize panels' });
    fireEvent.mouseDown(separator, { clientX: 200 });
    expect(document.body.style.cursor).toBe('col-resize');
    expect(document.body.style.userSelect).toBe('none');

    fireEvent.mouseMove(window, { clientX: 300 });
    expect(separator).toHaveAttribute('aria-valuenow', '55');

    unmount();
    expect(document.body.style.cursor).toBe('');
    expect(document.body.style.userSelect).toBe('');
  });

  it('reports the displayed split in aria-valuenow in fixed-width mode and updates when the container resizes', () => {
    let observedWidth = 1000;
    let resizeCallback: ResizeObserverCallback | null = null;
    const originalResizeObserver = globalThis.ResizeObserver;

    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }

    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: observedWidth,
      bottom: 600,
      width: observedWidth,
      height: 600,
      toJSON: () => ({}),
    }));

    try {
      render(
        <ResizablePanels
          left={<div>left</div>}
          right={<div>right</div>}
          leftPercent={55}
          minLeftPercent={30}
          maxLeftPercent={85}
          onResize={vi.fn()}
          rightWidthPx={320}
        />,
      );

      const separator = screen.getByRole('separator', { name: 'Resize panels' });
      // (1000 - 320) / 1000 = 68%
      expect(separator).toHaveAttribute('aria-valuenow', '68');

      // Container resizes to 800px while right pane stays 320px -> (800 - 320) / 800 = 60%
      observedWidth = 800;
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });
      expect(separator).toHaveAttribute('aria-valuenow', '60');
    } finally {
      rectSpy.mockRestore();
      vi.stubGlobal('ResizeObserver', originalResizeObserver);
    }
  });
});
