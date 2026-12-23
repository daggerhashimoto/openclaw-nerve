import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClampedText } from './ClampedText';

afterEach(() => vi.unstubAllGlobals());

describe('a text of six lines', () => {
  it('opens in place when there is more of it, and says nothing when there is not', () => {
    const { rerender } = render(<ClampedText text="Short." />);
    expect(screen.queryByRole('button')).toBeNull();
    const long = 'A sentence that goes on. '.repeat(40).trim();
    rerender(<ClampedText text={long} />);
    expect(screen.getByText(long)).toHaveAttribute('data-clamped', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(screen.getByText(long)).not.toHaveAttribute('data-clamped');
    expect(screen.getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('is cut by its lines too, and never by an ellipsis of ours', () => {
    const lines = Array.from({ length: 9 }, (_, i) => `Line ${i + 1}`).join('\n');
    const { container } = render(<ClampedText text={lines} />);
    expect(container.querySelector('p')?.textContent).toBe(lines);
    expect(screen.getByRole('button', { name: 'Show all' })).toBeInTheDocument();
  });

  it('looks again when it becomes narrower', () => {
    let resize = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect = disconnect;
    });
    const view = render(<ClampedText text="Short excerpt" />);
    Object.defineProperties(screen.getByText('Short excerpt'), { clientHeight: { value: 80 }, scrollHeight: { value: 140 } });
    expect(screen.queryByText('Show all')).toBeNull();
    act(() => resize());
    expect(screen.getByText('Show all')).toBeVisible();
    view.unmount();
    expect(disconnect).toHaveBeenCalled();
  });
});
