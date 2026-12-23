import { useEffect, useRef, type RefObject } from 'react';
import type { TaskStatus } from './types';

interface LaneNamesProps {
  lanes: readonly { status: TaskStatus; title: string; count: number }[];
  /** What the lanes scroll in. */
  scroller: RefObject<HTMLElement | null>;
}

const laneIn = (scroller: HTMLElement | null, status: TaskStatus) =>
  Array.from(scroller?.querySelectorAll<HTMLElement>('[data-lane]') ?? []).find((lane) => lane.dataset.lane === status);

/** The names of the lanes in a row, on phones and narrow windows. Each one goes to its lane. */
export function LaneNames({ lanes, scroller }: LaneNamesProps) {
  const nav = useRef<HTMLElement>(null);
  // A phone opens at the first lane that has something, once
  const opened = useRef(false);
  const first = lanes.find((lane) => lane.count > 0)?.status;
  useEffect(() => {
    if (opened.current || !first) return;
    opened.current = true;
    if (nav.current?.offsetWidth) laneIn(scroller.current, first)?.scrollIntoView?.({ block: 'nearest', inline: 'start' });
  }, [first, scroller]);

  return (
    <nav data-column-head ref={nav} className="lane-names" aria-label="Go to a lane">
      {lanes.map(({ status, title, count }) => (
        <button
          key={status}
          type="button"
          className="lane-name focus-inside"
          onClick={(event) => {
            event.currentTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
            laneIn(scroller.current, status)?.scrollIntoView?.({ block: 'nearest', inline: 'start' });
          }}
        >
          {title} <span className="type-mono">{count}</span>
        </button>
      ))}
    </nav>
  );
}
