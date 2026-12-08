import { render, screen, fireEvent } from '@testing-library/react';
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
});
