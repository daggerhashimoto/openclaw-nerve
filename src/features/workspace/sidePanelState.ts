/**
 * What the side panel shows and how much room it has, in one place for everyone who asks: the
 * panel itself, the columns around it, and the counts in the top bar.
 *
 * The last tab and the width are remembered in this browser. The whole window is remembered for
 * this window only: it survives a reload, and a new window starts with the chat in view.
 */
import { useSyncExternalStore } from 'react';

export type PanelTab = 'agents' | 'memory' | 'crons' | 'tasks' | 'config';

export interface SidePanelState {
  tab: PanelTab;
  openTab(tab: PanelTab): void;
  /** What the counts in the top bar ask for. The same one again shows everything. */
  only: 'failed' | 'working' | null;
  showOnly(kind: 'failed' | 'working'): void;
  whole: boolean;
  setWhole(whole: boolean): void;
  /** Width of the four wide tabs, in design pixels (text size 15). */
  width: number;
  setWidth(width: number): void;
}

/** Agents is as wide as this and never wider, in design pixels. */
export const AGENTS_WIDTH = 360;
/** What Files and Agents take up together, so opening a panel leaves the chat its width. */
export const PANEL_WIDTH = 608;
export const PANEL_LEAST = 440;
/** What the widest panel leaves of the window, so the chat stays readable. */
export const ROOM_FOR_CHAT = 520;

const TAB_KEY = 'nerve-workspace-tab';
/** The tab other than Agents that was open last. */
const WIDE_TAB_KEY = 'nerve-workspace-wide-tab';
const WIDTH_KEY = 'nerve-panel-width';
const WHOLE_KEY = 'nerve-panel-whole';

const TABS: readonly PanelTab[] = ['agents', 'memory', 'crons', 'tasks', 'config'];

function readTab(): PanelTab {
  try {
    const stored = localStorage.getItem(TAB_KEY);
    // The name this tab had before
    if (stored === 'kanban') return 'tasks';
    if (TABS.includes(stored as PanelTab)) return stored as PanelTab;
  } catch {
    /* ignore storage errors */
  }
  return 'agents';
}

/** Where the button of the compact layout leads that stands for the tabs after Agents. */
export function lastWideTab(): PanelTab {
  const { tab } = current();
  if (tab !== 'agents') return tab;
  try {
    const stored = localStorage.getItem(WIDE_TAB_KEY) as PanelTab;
    if (stored !== 'agents' && TABS.includes(stored)) return stored;
  } catch {
    /* ignore storage errors */
  }
  return 'memory';
}

function readWidth(): number {
  try {
    const stored = Number(localStorage.getItem(WIDTH_KEY));
    if (Number.isFinite(stored) && stored >= PANEL_LEAST) return stored;
  } catch {
    /* ignore storage errors */
  }
  return PANEL_WIDTH;
}

function readWhole(): boolean {
  try {
    return sessionStorage.getItem(WHOLE_KEY) === 'true';
  } catch {
    return false;
  }
}

function write(storage: () => Storage, key: string, value: string): void {
  try {
    storage().setItem(key, value);
  } catch {
    /* ignore storage errors */
  }
}

const listeners = new Set<() => void>();
let state: SidePanelState | null = null;

function change(next: Partial<SidePanelState>): void {
  const before = current();
  const changed = (Object.keys(next) as (keyof SidePanelState)[]).some((key) => next[key] !== before[key]);
  if (!changed) return;
  state = { ...before, ...next };
  for (const listener of listeners) listener();
}

function openTab(tab: PanelTab): void {
  write(() => localStorage, TAB_KEY, tab);
  if (tab !== 'agents') write(() => localStorage, WIDE_TAB_KEY, tab);
  // The list of agents is a column beside the chat and never fills the window
  if (tab === 'agents') write(() => sessionStorage, WHOLE_KEY, 'false');
  change(tab === 'agents' ? { tab, whole: false } : { tab });
}

function showOnly(kind: 'failed' | 'working'): void {
  const { tab, only } = current();
  openTab('agents');
  change({ only: tab === 'agents' && only === kind ? null : kind });
}

function setWhole(whole: boolean): void {
  const next = whole && current().tab !== 'agents';
  write(() => sessionStorage, WHOLE_KEY, String(next));
  change({ whole: next });
}

function setWidth(width: number): void {
  if (!Number.isFinite(width)) return;
  const next = Math.max(PANEL_LEAST, Math.round(width));
  write(() => localStorage, WIDTH_KEY, String(next));
  change({ width: next });
}

function current(): SidePanelState {
  if (!state) {
    const tab = readTab();
    state = { tab, openTab, only: null, showOnly, whole: tab !== 'agents' && readWhole(), setWhole, width: readWidth(), setWidth };
  }
  return state;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Every agent shows again, whatever the counts had asked for. */
export function showEverything(): void {
  change({ only: null });
}

/** The widest the panel can be in a window of `windowWidth`, both in design pixels. */
export function widestPanel(windowWidth: number): number {
  return Math.max(PANEL_LEAST, Math.floor(windowWidth - ROOM_FOR_CHAT));
}

/** Read what is stored again (tests). */
export function resetSidePanelState(): void {
  state = null;
  for (const listener of listeners) listener();
}

export function useSidePanelState(): SidePanelState {
  return useSyncExternalStore(subscribe, current, current);
}
