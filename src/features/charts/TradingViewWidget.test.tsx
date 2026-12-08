import { describe, it, expect, afterEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import TradingViewWidget from './TradingViewWidget';

describe('TradingViewWidget', () => {
  afterEach(() => {
    delete document.documentElement.dataset.theme;
  });

  it('rebuilds the TradingView embed when the document theme toggles between dark and light', async () => {
    document.documentElement.dataset.theme = 'dark';
    const { container } = render(
      <TradingViewWidget chart={{ type: 'tv', symbol: 'BITSTAMP:BTCUSD', interval: 'D', data: { labels: [] } }} />,
    );

    const readTheme = () => {
      const script = container.querySelector('script');
      expect(script).not.toBeNull();
      return (JSON.parse(script!.textContent || '{}') as { theme?: string }).theme;
    };

    expect(readTheme()).toBe('dark');

    document.documentElement.dataset.theme = 'light';
    await waitFor(() => {
      expect(readTheme()).toBe('light');
    });

    document.documentElement.dataset.theme = 'dark';
    await waitFor(() => {
      expect(readTheme()).toBe('dark');
    });
  });
});
