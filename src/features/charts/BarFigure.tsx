import type { ChartData } from './extractCharts';
import './charts.css';

/** The tallest bar, in design pixels, before it is rounded; its value stands above it. */
const TALLEST = 119.4;
/** From this many columns on the values have no room; they are in the tooltip and in the label. */
const VALUES_UP_TO = 14;
/** About as many names as fit under the line. */
const NAMES_UP_TO = 14;

const inWords = (value: number) => value.toLocaleString('en-US', { maximumFractionDigits: 2 });

interface Series {
  name: string;
  values: readonly number[];
}

/** Columns of 24, each with its value above it. The highest is lit; the others stand back. */
export function BarFigure({ chart: { title, data } }: { chart: ChartData }) {
  const { labels } = data;
  const series: Series[] = data.values ? [{ name: '', values: data.values }] : data.series ?? [];
  const all = series.flatMap(({ values }) => labels.map((_, i) => values[i] ?? 0));
  const highest = Math.max(0, ...all);
  const lowest = Math.min(0, ...all);
  const span = highest - lowest || 1;
  const one = series.length === 1;
  const top = one ? series[0].values.indexOf(Math.max(...series[0].values)) : -1;
  const showsValues = labels.length * series.length <= VALUES_UP_TO;
  const everyName = Math.ceil(labels.length / NAMES_UP_TO);
  const spoken = series.map(({ name, values }) => `${name ? `${name}: ` : ''}${labels.map((label, i) => `${label} ${inWords(values[i] ?? 0)}`).join(', ')}`).join('. ');

  return (
    <figure className="chart">
      {title && <figcaption className="type-small">{title}</figcaption>}
      {!one && (
        <ul className="chart-names">
          {series.map(({ name }, i) => <li key={name} className="type-small"><i data-series={i % 5} aria-hidden="true" />{name}</li>)}
        </ul>
      )}
      <div role="img" aria-label={`${title ? `${title}. ` : ''}${spoken}.`} className="chart-body">
        <div className="chart-columns" style={{ '--columns': labels.length, '--below': `${(-lowest / span) * TALLEST}` } as React.CSSProperties}>
          {labels.map((label, i) => (
            <div key={i} className="chart-column">
              {series.map(({ name, values }, n) => {
                const value = values[i] ?? 0;
                return (
                  <div key={name} className="chart-place" data-below={value < 0 || undefined} title={`${label}${name ? `, ${name}` : ''}: ${inWords(value)}`}>
                    {showsValues && <span className="type-mono" data-lit={i === top || undefined}>{inWords(value)}</span>}
                    <div className="chart-bar" data-lit={i === top || undefined} data-series={one ? undefined : n % 5}
                      style={{ '--tall': Math.round((Math.abs(value) / span) * TALLEST) } as React.CSSProperties} />
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        <div className="chart-labels" style={{ '--columns': labels.length } as React.CSSProperties}>
          {labels.map((label, i) => <span key={i} className="type-mono" data-lit={i === top || undefined}>{i % everyName === 0 ? label : ''}</span>)}
        </div>
      </div>
    </figure>
  );
}
