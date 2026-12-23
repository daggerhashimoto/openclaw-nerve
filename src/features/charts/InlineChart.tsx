import { Component, useMemo, lazy, Suspense, type ReactNode } from 'react';
import { PieChart, Pie, Cell, Tooltip, ResponsiveContainer } from 'recharts';
import { BarFigure } from './BarFigure';
import type { ChartData } from './extractCharts';
import { useThemeVersion } from './useThemeVersion';
import './charts.css';

const LightweightChart = lazy(() => import('./LightweightChart'));
const TradingViewWidget = lazy(() => import('./TradingViewWidget'));

function getCSSVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function getThemeColors() {
  return {
    chart: [1, 2, 3, 4, 5].map((n) => getCSSVar(`--color-chart-${n}`) || 'currentColor'),
    ground: getCSSVar('--color-background') || 'transparent',
  };
}

interface CustomTooltipProps {
  active?: boolean;
  payload?: Array<{ name?: string; value?: number }>;
}

function CustomTooltip({ active, payload }: CustomTooltipProps) {
  if (!active || !payload?.length) return null;
  return (
    <div className="chart-tip surface-float type-mono">
      {payload.map((entry, i) => <div key={i} className="text-heading">{entry.name}: {entry.value?.toLocaleString('en-US')}</div>)}
    </div>
  );
}

class ChartErrorBoundary extends Component<
  { resetKey: unknown; children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidUpdate(prevProps: { resetKey: unknown }) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  render() {
    if (this.state.hasError) {
      return <p className="type-small">Chart failed to render</p>;
    }
    return this.props.children;
  }
}

function InlineChartInner({ chart }: { chart: ChartData }) {
  // Resampled when the theme changes, so an open chart follows Night and Daylight
  const themeVersion = useThemeVersion();
  const colors = useMemo(() => {
    void themeVersion;
    return getThemeColors();
  }, [themeVersion]);
  const { type, title, data } = chart;

  if (type === 'tv') {
    return (
      <Suspense fallback={<div className="type-small">Loading TradingView chart</div>}>
        <TradingViewWidget chart={chart} />
      </Suspense>
    );
  }
  if (type === 'line' || type === 'area' || type === 'candle') {
    return (
      <Suspense fallback={<div className="h-[320px] w-full" />}>
        <LightweightChart chart={chart} />
      </Suspense>
    );
  }
  if (type === 'bar') return <BarFigure chart={chart} />;

  const slices = data.labels.map((name, i) => ({ name, value: data.values?.[i] ?? data.series?.[0]?.values[i] ?? 0 }));
  return (
    <figure className="chart">
      {title && <figcaption className="type-small">{title}</figcaption>}
      <div className="chart-body">
        <ResponsiveContainer width="100%" height={250}>
          <PieChart>
            <Pie data={slices} dataKey="value" nameKey="name" cx="50%" cy="50%" outerRadius={90} strokeWidth={2} stroke={colors.ground}>
              {slices.map((_, i) => <Cell key={i} fill={colors.chart[i % colors.chart.length]} />)}
            </Pie>
            <Tooltip content={<CustomTooltip />} />
          </PieChart>
        </ResponsiveContainer>
        <ul className="chart-names">
          {slices.map(({ name, value }, i) => (
            <li key={name} className="type-small"><i style={{ backgroundColor: colors.chart[i % colors.chart.length] }} aria-hidden="true" />{name} <span className="type-mono">{value.toLocaleString('en-US')}</span></li>
          ))}
        </ul>
      </div>
    </figure>
  );
}

export default function InlineChart({ chart }: { chart: ChartData }) {
  return (
    <ChartErrorBoundary resetKey={chart}>
      <InlineChartInner chart={chart} />
    </ChartErrorBoundary>
  );
}
