import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnimatedNumber } from './AnimatedNumber';

describe('AnimatedNumber', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-performance');
    vi.restoreAllMocks();
  });

  it('snaps directly to the new value without scheduling rAF when performance mode is on', () => {
    document.documentElement.setAttribute('data-performance', 'on');
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');

    const { rerender } = render(<AnimatedNumber value={10} />);
    expect(screen.getByText('10')).toBeInTheDocument();

    rerender(<AnimatedNumber value={42} />);
    expect(screen.getByText('42')).toBeInTheDocument();
    expect(rafSpy).not.toHaveBeenCalled();
  });

  it('snaps directly when prefers-reduced-motion is active', () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockReturnValue({
        matches: true,
        media: '(prefers-reduced-motion: reduce)',
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }),
    });
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');

    try {
      const { rerender } = render(<AnimatedNumber value={5} />);
      rerender(<AnimatedNumber value={99} />);

      expect(screen.getByText('99')).toBeInTheDocument();
      expect(rafSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });
});
