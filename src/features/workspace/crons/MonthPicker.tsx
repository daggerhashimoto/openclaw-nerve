import { useRef, useState, type KeyboardEvent } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { ToolButton } from '@/components/ui/ToolButton';
import { formatDate, formatDay } from '@/lib/timeWords';
import { dateOf, dateShifted, noonOf } from './cronDraft';

const HEADS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const WEEKS = 5;
/** How far the arrows go, so that a week of what was there stays. */
const TURN = 4;

interface MonthPickerProps {
  /** 2026-12-02. Empty while no day is picked. */
  value: string;
  now: number;
  onChange: (date: string) => void;
}

const mondayOf = (date: string) => dateShifted(date, -((new Date(noonOf(date)).getDay() + 6) % 7));

/** Five weeks to pick a day from. The arrow keys move by a day and a week, and turn the page at its end. */
export function MonthPicker({ value, now, onChange }: MonthPickerProps) {
  const today = dateOf(now);
  const start = mondayOf(today);
  const weeksFrom = (date: string) => Math.round((noonOf(mondayOf(date)) - noonOf(start)) / (7 * 86_400_000));
  // The page that has the picked day, in steps of the arrows
  const [first, setFirst] = useState(() => (!value || weeksFrom(value) < WEEKS ? 0 : Math.floor(weeksFrom(value) / TURN) * TURN));
  const grid = useRef<HTMLDivElement>(null);
  const days = Array.from({ length: WEEKS * 7 }, (_, i) => dateShifted(start, first * 7 + i));
  const reachable = days.includes(value) && value >= today ? value : days.find((date) => date >= today);

  const focusDay = (date: string) => requestAnimationFrame(() => grid.current?.querySelector<HTMLElement>(`[data-date="${date}"]`)?.focus());

  const move = (event: KeyboardEvent<HTMLButtonElement>) => {
    const by = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key];
    const from = event.currentTarget.dataset.date;
    if (by === undefined || !from) return;
    event.preventDefault();
    const to = dateShifted(from, by);
    if (to < today) return;
    onChange(to);
    const week = weeksFrom(to);
    if (week < first || week >= first + WEEKS) setFirst(Math.max(0, week < first ? first - TURN : first + TURN));
    focusDay(to);
  };

  return (
    <div className="cron-month" ref={grid} role="group" aria-label="Day">
      <div className="cron-week type-small" data-head="">
        <span className="cron-week-turn">
          <ToolButton icon={ChevronLeft} label="Earlier weeks" disabled={first === 0} onClick={() => setFirst(Math.max(0, first - TURN))} />
          <ToolButton icon={ChevronRight} label="Later weeks" onClick={() => setFirst(first + TURN)} />
        </span>
        {HEADS.map((head) => <span key={head} aria-hidden="true">{head}</span>)}
      </div>
      {Array.from({ length: WEEKS }, (_, week) => {
        const row = days.slice(week * 7, week * 7 + 7);
        const turn = row.find((date) => date.endsWith('-01'));
        return (
          <div key={row[0]} className="cron-week">
            <span className="type-small">{week === 0 || turn ? formatDate(noonOf(turn ?? row[0]), now, 'short').replace(/^\d+ /, '') : ''}</span>
            {row.map((date) => (
              <button
                key={date}
                type="button"
                className="cron-date-cell focus-inside"
                data-date={date}
                aria-label={formatDay(noonOf(date), now)}
                aria-current={date === today ? 'date' : undefined}
                aria-pressed={date === value}
                disabled={date < today}
                tabIndex={date === reachable ? 0 : -1}
                onClick={() => onChange(date)}
                onKeyDown={move}
              >
                {Number(date.slice(8))}
              </button>
            ))}
          </div>
        );
      })}
    </div>
  );
}
