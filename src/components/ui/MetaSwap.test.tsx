import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';
import { MetaSwap } from './MetaSwap';
import { PERFORMANCE_MODE_STORAGE_KEY } from '@/lib/performanceMode';

function lines(container: HTMLElement) {
  return Array.from(container.querySelectorAll<HTMLElement>('.meta-swap-line'));
}

describe('MetaSwap', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('shows the tool in primary text with what it does, and animates nothing on first paint', () => {
    const { container } = render(<MetaSwap name="read" text="Reading src/types.ts" />);

    const [only] = lines(container);
    expect(lines(container)).toHaveLength(1);
    expect(only).toHaveTextContent('read Reading src/types.ts');
    expect(only.querySelector('.text-foreground')).toHaveTextContent('read');
    expect(only).not.toHaveClass('meta-swap-in');
  });

  it('keeps the old words until their animation ends, then drops them', () => {
    const { container, rerender } = render(<MetaSwap text="thinking" />);

    rerender(<MetaSwap name="read" text="Reading src/types.ts" />);

    const [leaving, arriving] = lines(container);
    expect(leaving).toHaveClass('meta-swap-out');
    expect(leaving).toHaveAttribute('aria-hidden', 'true');
    expect(leaving).toHaveTextContent('thinking');
    expect(arriving).toHaveClass('meta-swap-in');
    expect(arriving).toHaveTextContent('read Reading src/types.ts');

    fireEvent.animationEnd(leaving);

    expect(lines(container)).toHaveLength(1);
    expect(container).not.toHaveTextContent('thinking');
  });

  it('swaps for a second call to the same tool with a new description, and not for identical words', () => {
    const { container, rerender } = render(<MetaSwap name="read" text="Reading a.ts" />);

    rerender(<MetaSwap name="read" text="Reading a.ts" />);
    expect(lines(container)).toHaveLength(1);

    rerender(<MetaSwap name="read" text="Reading b.ts" />);
    expect(lines(container)).toHaveLength(2);
    expect(lines(container)[0]).toHaveTextContent('read Reading a.ts');
    expect(lines(container)[1]).toHaveTextContent('read Reading b.ts');
  });

  it('clears the old words after a moment even when no animation ever runs', () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<MetaSwap text="thinking" />);

    rerender(<MetaSwap text="streaming" />);
    expect(lines(container)).toHaveLength(2);

    act(() => {
      vi.advanceTimersByTime(500);
    });

    expect(lines(container)).toHaveLength(1);
    expect(container).toHaveTextContent('streaming');
  });

  it('cuts at once under reduced motion: the new words only, never both', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const { container, rerender } = render(<MetaSwap text="thinking" />);

    rerender(<MetaSwap text="streaming" />);

    expect(lines(container)).toHaveLength(1);
    expect(container).toHaveTextContent('streaming');
    expect(container).not.toHaveTextContent('thinking');
  });

  it('cuts at once in performance mode', () => {
    localStorage.setItem(PERFORMANCE_MODE_STORAGE_KEY, 'true');
    const { container, rerender } = render(<MetaSwap text="thinking" />);

    rerender(<MetaSwap text="streaming" />);

    expect(lines(container)).toHaveLength(1);
    expect(container).toHaveTextContent('streaming');
  });
});
