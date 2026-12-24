import { useCallback, useEffect, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { cn } from '@/lib/utils';
import { Lamp } from './Lamp';

export interface StripTab<Id extends string> {
  id: Id;
  name: string;
  disabled?: boolean;
  /** Something in it waits for the operator, in a few words: "not saved". */
  waits?: string;
}

interface TabStripProps<Id extends string> {
  /** What the tabs are of, for screen readers. */
  label: string;
  tabs: readonly StripTab<Id>[];
  active: Id;
  onChange: (id: Id) => void;
  /** The ids of a tab and of what it opens, so that each names the other. */
  idOf?: (id: Id) => string;
  panelOf?: (id: Id) => string;
  className?: string;
}

/**
 * Words in a row that stand on a rule. A diamond on that rule marks the open one and slides to the
 * next. Left, Right, Home and End move through them, and one Tab press leaves them. The element
 * around it draws the rule; where the words have no room the row scrolls sideways.
 */
export function TabStrip<Id extends string>({ label, tabs, active, onChange, idOf, panelOf, className }: TabStripProps<Id>) {
  const list = useRef<HTMLDivElement>(null);
  const mark = useRef<HTMLSpanElement>(null);

  const place = useCallback(() => {
    const row = list.current;
    const open = row?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!row || !open || !mark.current || open.offsetWidth === 0) return;
    mark.current.style.setProperty('--tab-at', `${open.offsetLeft + open.offsetWidth / 2 - mark.current.offsetWidth / 2}px`);
    if (open.offsetLeft < row.scrollLeft) row.scrollLeft = open.offsetLeft;
    else row.scrollLeft = Math.max(row.scrollLeft, open.offsetLeft + open.offsetWidth - row.clientWidth);
  }, []);

  useLayoutEffect(place, [place, active, tabs.length]);
  useEffect(() => {
    // From now on it moves. The first time it is simply there.
    const first = requestAnimationFrame(() => { if (mark.current) mark.current.dataset.moves = ''; });
    // Fonts that arrive, and another text size
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    for (const tab of Array.from(list.current?.querySelectorAll('[role="tab"]') ?? [])) observer?.observe(tab);
    return () => {
      cancelAnimationFrame(first);
      observer?.disconnect();
    };
  }, [place, tabs.length]);

  const press = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const open = tabs.filter((tab) => !tab.disabled);
    if (open.length === 0) return;
    const at = Math.max(0, open.findIndex((tab) => tab.id === active));
    const to = {
      ArrowRight: (at + 1) % open.length, ArrowLeft: (at + open.length - 1) % open.length, Home: 0, End: open.length - 1,
    }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    onChange(open[to].id);
    event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[tabs.indexOf(open[to])]?.focus();
  };

  return (
    <div ref={list} className={cn('tab-strip', className)} role="tablist" aria-label={label} onKeyDown={press}>
      {tabs.map(({ id, name, disabled, waits }) => (
        <button
          key={id}
          type="button"
          role="tab"
          id={idOf?.(id)}
          className="tab-strip-tab"
          aria-selected={id === active}
          aria-controls={id === active ? panelOf?.(id) : undefined}
          tabIndex={id === active ? 0 : -1}
          disabled={disabled}
          onClick={() => onChange(id)}
        >
          {name}
          {waits && <Lamp state="operator" label={waits} />}
        </button>
      ))}
      <span ref={mark} className="tab-strip-mark" aria-hidden="true" />
    </div>
  );
}
