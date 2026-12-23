import { useEffect, useRef } from 'react';
import type { ChartData } from './extractCharts';
import { useThemeVersion } from './useThemeVersion';

/**
 * TradingView Advanced Chart widget using official script injection.
 *
 * TradingView's embed pattern requires a <script> tag with the config as
 * JSON text content: the script creates the iframe internally and handles
 * referrer/origin validation. Direct iframe URLs return 403.
 */
export default function TradingViewWidget({ chart }: { chart: ChartData }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const symbol = chart.symbol || 'TVC:GOLD';
  const interval = chart.interval || 'W';
  const themeVersion = useThemeVersion();

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // Clear any previous widget
    container.innerHTML = '';

    // Build the official TradingView widget structure
    const wrapper = document.createElement('div');
    wrapper.className = 'tradingview-widget-container';
    wrapper.style.height = '100%';
    wrapper.style.width = '100%';

    const widgetDiv = document.createElement('div');
    widgetDiv.className = 'tradingview-widget-container__widget';
    widgetDiv.style.height = '100%';
    widgetDiv.style.width = '100%';
    wrapper.appendChild(widgetDiv);

    const script = document.createElement('script');
    script.type = 'text/javascript';
    script.src = 'https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js';
    script.async = true;
    script.textContent = JSON.stringify({
      autosize: true,
      symbol,
      interval,
      timezone: 'Etc/UTC',
      // The embed takes the theme in force when it mounts
      theme: document.documentElement.dataset.theme === 'light' ? 'light' : 'dark',
      style: '1',
      locale: 'en',
      toolbar_bg: getComputedStyle(document.documentElement).getPropertyValue('--color-card').trim(),
      enable_publishing: false,
      hide_side_toolbar: false,
      allow_symbol_change: true,
      save_image: false,
      withdateranges: true,
      hide_volume: false,
      studies: [],
    });
    wrapper.appendChild(script);

    container.appendChild(wrapper);

    return () => {
      container.innerHTML = '';
    };
  }, [symbol, interval, themeVersion]);

  return (
    <figure className="chart">
      {chart.title && <figcaption className="type-small">{chart.title}</figcaption>}
      <div ref={containerRef} className="chart-body chart-market" />
    </figure>
  );
}
