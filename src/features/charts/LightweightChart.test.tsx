/** Tests for LightweightChart: how the library is configured for the chart's labels. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import type { ChartData } from './extractCharts';

const { createChart } = vi.hoisted(() => ({ createChart: vi.fn() }));

vi.mock('lightweight-charts', () => ({
  createChart,
  ColorType: { Solid: 'solid' },
  CrosshairMode: { Magnet: 1 },
  LineSeries: 'line',
  AreaSeries: 'area',
  CandlestickSeries: 'candlestick',
}));

import LightweightChart from './LightweightChart';

type ChartOptions = {
  timeScale: { tickMarkFormatter: (time: number) => string };
  localization?: { timeFormatter?: (time: number) => string };
};

describe('LightweightChart', () => {
  beforeEach(() => {
    createChart.mockReset();
    createChart.mockReturnValue({
      addSeries: () => ({ setData: vi.fn() }),
      timeScale: () => ({ fitContent: vi.fn() }),
      remove: vi.fn(),
    });
  });

  function chartOptions(): ChartOptions {
    expect(createChart).toHaveBeenCalledTimes(1);
    return createChart.mock.calls[0][1] as ChartOptions;
  }

  it.each(['line', 'area', 'candle'] as const)('labels the %s chart crosshair with the point label', (type) => {
    const chart: ChartData = {
      type,
      title: 'Revenue',
      data: { labels: ['Q1', 'Q2', 'Q3'], values: [10, 20, 30] },
    };
    render(<LightweightChart chart={chart} />);

    const { localization, timeScale } = chartOptions();
    // The crosshair label must name the category, not format the index as a 1970 date.
    expect(localization?.timeFormatter?.(2)).toBe('Q3');
    expect(localization?.timeFormatter?.(0)).toBe('Q1');
    // The axis ticks use the same labels.
    expect(timeScale.tickMarkFormatter(1)).toBe('Q2');
  });

  it('leaves the crosshair label empty between points', () => {
    const chart: ChartData = {
      type: 'line',
      data: { labels: ['Mar', 'Apr'], values: [1, 2] },
    };
    render(<LightweightChart chart={chart} />);

    expect(chartOptions().localization?.timeFormatter?.(5)).toBe('');
  });

  it('renders a clean fallback alert when chart initialization or setData throws', async () => {
    const remove = vi.fn();
    createChart.mockReturnValueOnce({
      addSeries: () => ({
        setData: () => { throw new Error('invalid series point'); },
      }),
      timeScale: () => ({ fitContent: vi.fn() }),
      remove,
    });

    const chart: ChartData = {
      type: 'line',
      data: { labels: ['A', 'B'], values: [1, 2] },
    };
    const { getByRole } = render(<LightweightChart chart={chart} />);
    await waitFor(() => {
      expect(getByRole('alert')).toHaveTextContent('Chart failed to render');
    });
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('computes signed percentage deltas correctly from a negative baseline', () => {
    const positiveDelta: ChartData = {
      type: 'line',
      title: 'Net PnL',
      data: { labels: ['Jan', 'Feb'], values: [-100, 100] },
    };
    const { getByText, rerender } = render(<LightweightChart chart={positiveDelta} />);
    const gain = getByText('+200.0%');
    expect(gain).toHaveClass('text-green');

    const negativeDelta: ChartData = {
      type: 'line',
      title: 'Net PnL',
      data: { labels: ['Jan', 'Feb'], values: [-100, -150] },
    };
    rerender(<LightweightChart chart={negativeDelta} />);
    const loss = getByText('-50.0%');
    expect(loss).toHaveClass('text-red-text');
  });
});
