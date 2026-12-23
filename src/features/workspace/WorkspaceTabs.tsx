import { useCallback, useEffect, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { Lamp } from '@/components/ui/Lamp';
import type { PanelTab } from './sidePanelState';
import { tabId, tabPanelId } from './tabIds';

/** What a tab reports before it is opened. A tab has a lamp, never a number. */
export interface TabLamp {
  state: 'error' | 'operator';
  label: string;
}

export type TabLamps = Partial<Record<PanelTab, TabLamp | null>>;

const TABS: { id: PanelTab; name: string }[] = [
  { id: 'agents', name: 'Agents' },
  { id: 'memory', name: 'Memory' },
  { id: 'crons', name: 'Crons' },
  { id: 'tasks', name: 'Tasks' },
  { id: 'config', name: 'Config' },
];

interface WorkspaceTabsProps {
  activeTab: PanelTab;
  onTabChange: (tab: PanelTab) => void;
  lamps: TabLamps;
  /** Tasks is left out when the board is turned off in Settings. */
  showTasks?: boolean;
}

/**
 * The tabs of the side panel. A diamond on the rule below them marks the open one and slides to the
 * next. Left, Right, Home and End move through them, and one Tab press leaves them.
 */
export function WorkspaceTabs({ activeTab, onTabChange, lamps, showTasks = true }: WorkspaceTabsProps) {
  const list = useRef<HTMLDivElement>(null);
  const mark = useRef<HTMLSpanElement>(null);
  const tabs = showTasks ? TABS : TABS.filter((tab) => tab.id !== 'tasks');

  const place = useCallback(() => {
    const open = list.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!open || !mark.current || open.offsetWidth === 0) return;
    const middle = open.offsetLeft + open.offsetWidth / 2 - mark.current.offsetWidth / 2;
    mark.current.style.setProperty('--panel-tab-at', `${middle}px`);
    const row = list.current!;
    if (open.offsetLeft < row.scrollLeft) row.scrollLeft = open.offsetLeft;
    else row.scrollLeft = Math.max(row.scrollLeft, open.offsetLeft + open.offsetWidth - row.clientWidth);
  }, []);

  useLayoutEffect(place, [place, activeTab, lamps, tabs.length]);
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
    const now = Math.max(0, tabs.findIndex((tab) => tab.id === activeTab));
    const next = event.key === 'ArrowRight' ? (now + 1) % tabs.length
      : event.key === 'ArrowLeft' ? (now + tabs.length - 1) % tabs.length
      : event.key === 'Home' ? 0
      : event.key === 'End' ? tabs.length - 1
      : -1;
    if (next < 0) return;
    event.preventDefault();
    onTabChange(tabs[next].id);
    event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  };

  return (
    <div ref={list} className="panel-tabs" role="tablist" aria-label="Side panel" onKeyDown={press}>
      {tabs.map(({ id, name }) => {
        const open = id === activeTab;
        const lamp = lamps[id];
        return (
          <button
            key={id}
            type="button"
            role="tab"
            id={tabId(id)}
            className="panel-tab"
            aria-selected={open}
            aria-controls={tabPanelId(id)}
            tabIndex={open ? 0 : -1}
            onClick={() => onTabChange(id)}
          >
            <span>{name}</span>
            {/* A space, so its name does not run into the tab's */}
            {lamp && <>{' '}<Lamp state={lamp.state} label={lamp.label} /></>}
          </button>
        );
      })}
      <span ref={mark} className="panel-tab-mark" aria-hidden="true" />
    </div>
  );
}
