/** Five weeks of notes as cells. A lit cell is a day with something in it, and a taller one has more. */

import type { ComponentProps } from 'react';
import { formatDate } from '@/lib/timeWords';
import { dayWords, middayOf, stripWeeks } from './dayStrip';

interface DayStripProps extends ComponentProps<'div'> {
  /** The Monday of the last week. */
  lastWeek: string;
  /** How many lines each day has. A day that is not in it has no notes and cannot be pressed. */
  counts: ReadonlyMap<string, number>;
  /** The day that is open below. */
  open: string | null;
  /** Days that are lit without being open: today, or where a search was found. The others go dim in a search. */
  lit: ReadonlySet<string>;
  searching: boolean;
  now: number;
  onPick: (date: string) => void;
}

/** One line is 8 high, two are 12, and from three on it is 16. */
const steps = (lines: number) => Math.min(3, Math.max(1, lines));

export function DayStrip({ lastWeek, counts, open, lit, searching, now, onPick, ...props }: DayStripProps) {
  return (
    <div className="memory-strip" role="group" aria-label="Days with notes" {...props}>
      {stripWeeks(lastWeek).map(({ monday, days }) => (
        <div key={monday} className="memory-week">
          <div className="memory-cells">
            {days.map((date) => {
              const lines = counts.get(date);
              if (lines === undefined) return <span key={date} className="memory-cell" />;
              const label = `${dayWords(date, now).full}, ${lines} ${lines === 1 ? 'line' : 'lines'}`;
              const state = open === date ? 'open' : lit.has(date) ? 'lit' : searching ? 'dim' : undefined;
              return (
                <button
                  key={date}
                  type="button"
                  className="memory-cell"
                  data-lines={steps(lines)}
                  data-state={state}
                  aria-label={state === 'lit' && searching ? `${label}, found` : label}
                  aria-pressed={open === date}
                  title={label}
                  onClick={() => onPick(date)}
                />
              );
            })}
          </div>
          <span className="type-mono">{formatDate(middayOf(monday), now, 'short')}</span>
        </div>
      ))}
    </div>
  );
}
