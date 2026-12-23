/** Tests for the ContextMeter component. */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ContextMeter } from './ContextMeter';

describe('ContextMeter', () => {
  it('renders with normal usage', () => {
    render(<ContextMeter used={5000} limit={100000} />);
    expect(screen.getByText('Context')).toBeInTheDocument();
  });

  it('shows token count', () => {
    const { container } = render(<ContextMeter used={10000} limit={100000} />);
    // AnimatedNumber renders the formatted value (e.g. "10K")
    expect(container.textContent).toMatch(/10/);
  });

  it('does not show warning icon at low usage', () => {
    const { container } = render(<ContextMeter used={1000} limit={100000} />);
    // 1% usage — AlertTriangle SVG should not be present
    const svgs = container.querySelectorAll('svg');
    expect(svgs).toHaveLength(0);
  });

  it('renders at zero usage', () => {
    const { container } = render(<ContextMeter used={0} limit={100000} />);
    expect(container).toBeTruthy();
    expect(screen.getByText('Context')).toBeInTheDocument();
  });

  it('handles full usage without crashing', () => {
    const { container } = render(<ContextMeter used={100000} limit={100000} />);
    expect(container).toBeTruthy();
  });

  it('handles over-limit usage without crashing', () => {
    const { container } = render(<ContextMeter used={150000} limit={100000} />);
    expect(container).toBeTruthy();
  });

  it('includes tooltip with usage info', () => {
    const { container } = render(<ContextMeter used={50000} limit={100000} />);
    // The outer div has a title attribute
    const tooltipEl = container.querySelector('[title]');
    expect(tooltipEl).toBeTruthy();
    const title = tooltipEl?.getAttribute('title') || '';
    expect(title).toContain('50%');
  });

  it('reads as a percentage of the window', () => {
    render(<ContextMeter used={122000} limit={200000} />);
    expect(screen.getByText('61% of 200k')).toBeInTheDocument();
  });

  it('fills the line in blue, in orange from 75% and in red from 90%', () => {
    const { container, rerender } = render(<ContextMeter used={74000} limit={100000} />);
    const fill = () => container.querySelector('.context-line > span');
    expect(fill()).toHaveClass('bg-info');
    expect(fill()).toHaveStyle({ width: '74%' });

    rerender(<ContextMeter used={75000} limit={100000} />);
    expect(fill()).toHaveClass('bg-operator');
    expect(screen.getByRole('meter').title).toContain('Approaching the context limit');

    rerender(<ContextMeter used={90000} limit={100000} />);
    expect(fill()).toHaveClass('bg-red');
    expect(screen.getByRole('meter').title).toContain('Nearly full');
  });
});
