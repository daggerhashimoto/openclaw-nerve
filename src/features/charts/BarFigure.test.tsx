import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BarFigure } from './BarFigure';
import type { ChartData } from './extractCharts';

const bars = (data: ChartData['data']) => render(<BarFigure chart={{ type: 'bar', title: 'Load', data }} />).container;
const heights = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>('.chart-bar')].map((bar) => bar.style.getPropertyValue('--tall'));

describe('BarFigure', () => {
  it('lights the highest bar, gives each its value, and says them all', () => {
    const root = bars({ labels: ['Mon', 'Tue', 'Wed'], values: [97, 412, 233] });
    expect(heights(root)).toEqual(['28', '119', '68']);
    expect([...root.querySelectorAll('.chart-bar')].map((bar) => bar.hasAttribute('data-lit'))).toEqual([false, true, false]);
    expect(screen.getByRole('img', { name: 'Load. Mon 97, Tue 412, Wed 233.' })).toBeInTheDocument();
  });

  it('stands several series side by side and names them', () => {
    const root = bars({ labels: ['a', 'b'], series: [{ name: 'In', values: [1, 2] }, { name: 'Out', values: [2, 1] }] });
    expect(root.querySelectorAll('.chart-column')).toHaveLength(2);
    expect(root.querySelectorAll('.chart-bar')).toHaveLength(4);
    expect(root.querySelector('.chart-names')).toHaveTextContent('InOut');
  });

  it('draws what is below zero under the line', () => {
    const root = bars({ labels: ['a', 'b'], values: [10, -10] });
    expect([...root.querySelectorAll('.chart-place')].map((place) => place.hasAttribute('data-below'))).toEqual([false, true]);
  });

  it('leaves values and most names to the tooltip when there are many columns', () => {
    const labels = Array.from({ length: 40 }, (_, i) => `d${i}`);
    const root = bars({ labels, values: labels.map((_, i) => i) });
    expect(root.querySelector('.chart-place > span')).toBeNull();
    expect([...root.querySelectorAll('.chart-labels > span')].filter((label) => label.textContent).length).toBeLessThanOrEqual(14);
    expect(root.querySelectorAll('[title="d7: 7"]')).toHaveLength(1);
  });

  it('draws nothing out of nothing', () => {
    expect(heights(bars({ labels: [], values: [] }))).toEqual([]);
    expect(heights(bars({ labels: ['a'], values: [0] }))).toEqual(['0']);
  });
});
