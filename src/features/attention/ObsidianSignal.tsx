import { memo, useId } from 'react';

interface SignalProps {
  failing: number;
  waiting: number;
  working: number;
  live: boolean;
  date?: string;
}

const numbers = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];

// Two cubic curves per filament. Compute once, not on the board clock or animation frames.
const filaments = Array.from({ length: 32 }, (_, i) => {
  const t = i / 31;
  return [
    `M0 ${92 - t * 45}`,
    `C170 ${56 + t * 205} 202 ${-48 + t * 160} 373 ${57 + t * 44}`,
    `S575 ${100 - t * 105} 690 ${-20 + t * 134}`,
  ].join(' ');
});

/** A visual lead only. The existing h1 still gives the complete, accessible count breakdown. */
export const ObsidianSignal = memo(function ObsidianSignal({ failing, waiting, working, live, date }: SignalProps) {
  const gradient = useId();
  // Incomplete sources must never imply an all-clear. Leave empty/loading copy to the board.
  const count = failing || waiting || working;
  const number = numbers[count] ?? String(count);
  const title = failing
    ? `${number} ${count === 1 ? 'failure needs' : 'failures need'} attention.`
    : waiting
      ? `${number} ${count === 1 ? 'decision needs' : 'decisions need'} you.`
      : 'Work in progress.';

  return (
    <div className="obsidian-signal" aria-hidden="true" data-running={live && working > 0}>
      {date && <span>{date}</span>}
      {live && count > 0 && <p>{title}</p>}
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
