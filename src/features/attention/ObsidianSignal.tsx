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

// The traces follow two offset crests. Vary phase as well as height so
// the highlights gather into seams instead of a solid crossing point.
const filaments = Array.from({ length: 28 }, (_, i) => {
  const t = i / 27;
  const crest = 236 + 134 * t;
  return [
    `M-20 ${98 - 49 * t}`,
    `C124 ${184 + 52 * t} ${crest - 126} ${8 + 116 * t} ${crest} ${25 + 78 * t}`,
    `C${crest + 127} ${42 + 42 * t} ${495 + 30 * t} ${202 - 131 * t} 676 ${-24 + 168 * t}`,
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
    <span className="obsidian-signal" aria-hidden="true" data-running={live && working > 0}>
      {date && <span>{date}</span>}
      {live && count > 0 && <span className="signal-title">{title}</span>}
      {live && facts.length > 0 && (
        <span className="signal-facts">{facts.map(fact => <span key={String(fact)}>{fact}</span>)}</span>
      )}
      <svg viewBox="0 0 640 170" preserveAspectRatio="none" fill="none" focusable="false">
        <defs>
          <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1="0" x2="640">
            <stop stopColor="#625b55" stopOpacity="0" />
            <stop offset=".22" stopColor="#918e8c" stopOpacity=".38" />
            <stop offset=".29" stopColor="#ffefe0" />
            <stop offset=".38" stopColor="#bd926f" stopOpacity=".62" />
            <stop offset=".53" stopColor="#ff9047" />
            <stop offset=".595" stopColor="#fff1d1" />
            <stop offset=".68" stopColor="#ff9c54" />
            <stop offset=".88" stopColor="#aa6441" stopOpacity=".67" />
            <stop offset="1" stopColor="#fda064" />
          </linearGradient>
        </defs>
        <g stroke={`url(#${gradient})`} strokeWidth="1">
          {filaments.map((d, i) => (
            <path key={d} d={d} opacity={.94 - i / 39} vectorEffect="non-scaling-stroke" />
          ))}
        </g>
      </svg>
    </span>
  );
});
