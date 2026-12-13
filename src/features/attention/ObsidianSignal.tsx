import { memo, useId } from 'react';

interface SignalProps {
  failing: number;
  waiting: number;
  working: number;
  done?: number;
  later?: number;
  live: boolean;
  date?: string;
}

const numbers = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];

// Two cubic curves per filament. Compute once, not on the board clock or animation frames.
const filaments = Array.from({ length: 32 }, (_, i) => {
  const t = i / 31;
  return [
    `M0 ${75 + t * 34}`,
    `C150 ${185 - t * 135} ${166 + t * 152} ${-94 + t * 305} 370 ${60 + t * 34}`,
    `S558 ${112 - t * 90} 690 ${-17 + t * 151}`,
  ].join(' ');
});

/** A visual lead only. The existing h1 still gives the complete, accessible count breakdown. */
export const ObsidianSignal = memo(function ObsidianSignal({ failing, waiting, working, live, date, done = 0, later = 0 }: SignalProps) {
  const gradient = useId();
  // Incomplete sources must never imply an all-clear. Leave empty/loading copy to the board.
  const count = failing || waiting || working;
  const number = numbers[count] ?? String(count);
  const title = failing
    ? `${number} ${count === 1 ? 'failure needs' : 'failures need'} attention.`
    : waiting
      ? `${number} ${count === 1 ? 'decision needs' : 'decisions need'} you.`
      : 'Work in progress.';

  // Only secondary facts follow the lead. When a failure leads, decisions still matter.
  const facts = [
    failing > 0 && waiting > 0 && `${waiting} waiting on you`,
    working > 0 && `${working} working`,
    done > 0 && `${done} done`,
    later > 0 && `${later} later`,
  ].filter(Boolean);

  return (
    <div className="obsidian-signal" aria-hidden="true" data-running={live && working > 0}>
      {date && <span>{date}</span>}
      {live && count > 0 && <p>{title}</p>}
      {live && facts.length > 0 && (
        <div className="signal-facts">{facts.map(fact => <span key={String(fact)}>{fact}</span>)}</div>
      )}
      <svg viewBox="0 0 640 170" preserveAspectRatio="none" fill="none" focusable="false">
        <defs>
          <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1="0" x2="640">
            <stop stopColor="#887163" stopOpacity="0" />
            <stop offset=".24" stopColor="#C6BFB3" stopOpacity=".18" />
            <stop offset=".39" stopColor="#FFF5E5" stopOpacity=".85" />
            <stop offset=".51" stopColor="#B97848" stopOpacity=".58" />
            <stop offset=".62" stopColor="#FFA262" />
            <stop offset=".68" stopColor="#FFE1BA" />
            <stop offset=".81" stopColor="#B57045" stopOpacity=".55" />
            <stop offset="1" stopColor="#F19B57" stopOpacity=".9" />
          </linearGradient>
        </defs>
        <g stroke={`url(#${gradient})`} strokeWidth=".85">
          {filaments.map((d, i) => (
            <path key={d} d={d} opacity={1 - i / 46} vectorEffect="non-scaling-stroke" />
          ))}
        </g>
      </svg>
    </div>
  );
});
