import { useEffect, useRef, type RefObject } from 'react';

interface Props {
  lanes: { title: string; status: string; count: number }[];
  track: RefObject<HTMLDivElement | null>;
  selectedId?: string;
}

/** Jump within the board without moving the page or changing the active filters. */
export function NightLanes({ lanes, track, selectedId }: Props) {
  const first = lanes.findIndex(lane => lane.count > 0);
  const opened = useRef(false);
  const revealed = useRef<string | undefined>(undefined);
  const nav = useRef<HTMLElement>(null);
  // The scroll container is the next sibling. Its ref is attached after this nav mounts.
  useEffect(() => {
    const board = track.current;
    if (!board) return;
    if (!selectedId) revealed.current = undefined;
    if (selectedId) {
      if (revealed.current === selectedId) return;
      const card = Array.from(board.querySelectorAll<HTMLElement>('[data-task-id]')).find(el => el.dataset.taskId === selectedId);
      if (!card) return;
      revealed.current = selectedId;
      card.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      opened.current = true;
    } else if (!opened.current && first >= 0) {
      opened.current = true;
      if (nav.current?.offsetWidth) board.querySelectorAll<HTMLElement>('[data-status]')[first]?.scrollIntoView?.({ block: 'nearest', inline: 'start' });
    }
  }, [first, selectedId, track, lanes]);

  return (
    <nav className="night-lanes" ref={nav} aria-label="Jump to a column">
      {lanes.map(({ title, count, status }, i) => (
        <button key={status} type="button" onClick={event => {
          event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          track.current?.querySelectorAll<HTMLElement>('[data-status]')[i]?.scrollIntoView({ block: 'nearest', inline: 'start' });
        }}>{title} <span>{count}</span></button>
      ))}
    </nav>
  );
}
