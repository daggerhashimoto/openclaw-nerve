import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { SummaryShimmer } from './textBits';

afterEach(() => {
  localStorage.clear();
});

describe('SummaryShimmer', () => {
  it('draws one quiet bar per line at its width, hidden from assistive tech', () => {
    render(<SummaryShimmer widths={['100%', '61%']} className="text-[1rem] leading-relaxed" />);
    const shimmer = screen.getByTestId('summary-shimmer');
    expect(shimmer).toHaveAttribute('aria-hidden', 'true');
    expect(shimmer).toHaveClass('summary-shimmer', 'leading-relaxed');
    const bars = [...shimmer.children].map((line) => line.firstElementChild as HTMLElement);
    expect(bars.map((bar) => bar.style.width)).toEqual(['100%', '61%']);
    // It joins the page's one clock, so every placeholder's light passes together.
    expect(shimmer.style.getPropertyValue('--shimmer-phase')).toMatch(/^-?\d+ms$/);
    expect(shimmer).not.toHaveClass('summary-shimmer-still');
  });

  it('holds still in performance mode', () => {
    localStorage.setItem('nerve:performanceMode', 'true');
    render(<SummaryShimmer widths={['100%']} />);
    expect(screen.getByTestId('summary-shimmer')).toHaveClass('summary-shimmer-still');
  });
});
