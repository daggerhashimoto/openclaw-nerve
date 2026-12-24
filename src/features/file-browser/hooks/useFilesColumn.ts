/**
 * Where the Files column stands. Widths are in design pixels, one pixel at a text size of 15, so
 * the column and the windows it fits in grow with the text.
 *
 * In a wide window it is there until the operator puts it away, and that is remembered. In a
 * narrow one, or beside an open panel, it steps aside by itself so the chat keeps its width; one
 * press brings it back until the next panel opens. On a compact layout it is a drawer.
 */
import { useCallback, useState } from 'react';
import { AGENTS_WIDTH, PANEL_LEAST } from '@/features/workspace/sidePanelState';
import { useMediaQuery } from '@/hooks/useMediaQuery';

export const FILES_WIDTH = 248;
export const FILES_LEAST = 160;
export const FILES_MOST = 400;
/** The chat is never narrower than this beside its neighbours. */
export const CHAT_LEAST = 480;
/** What the narrowest column beside it takes: the list of agents and the rule at its left. */
const AGENTS_REACH = AGENTS_WIDTH + 1;
const COMPACT = 900;

/** The widest window that has the compact layout, in pixels: larger text needs the columns sooner. */
export function compactUpTo(textSize: number): number {
  return Math.max(COMPACT, Math.floor(((CHAT_LEAST + AGENTS_REACH) * textSize) / 15));
}
/** Below this width of the window Files step aside, and below the second while a panel is open. */
const ROOM_FOR_FILES = 1240;
const ROOM_FOR_FILES_AND_PANEL = 1600;

const AWAY_KEY = 'nerve-file-tree-collapsed';
const WIDTH_KEY = 'nerve-file-tree-width';

function readAway(): boolean {
  try {
    return localStorage.getItem(AWAY_KEY) === 'true';
  } catch {
    return false;
  }
}

function clampWidth(width: number): number {
  return Math.max(FILES_LEAST, Math.min(FILES_MOST, Math.round(width)));
}

function readWidth(): number {
  try {
    const stored = Number(localStorage.getItem(WIDTH_KEY) || FILES_WIDTH);
    return Number.isFinite(stored) ? clampWidth(stored) : FILES_WIDTH;
  } catch {
    return FILES_WIDTH;
  }
}

function store(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Without storage the choice holds until the page closes.
  }
}

/** True while the window is narrower than `width` design pixels. */
function useNarrowerThan(width: number, textSize: number): boolean {
  // A hair less, so a window of exactly this width counts as wide enough on every screen density
  return useMediaQuery(`(max-width: ${((width * textSize) / 15 - 0.02).toFixed(2)}px)`);
}

interface FilesColumnOptions {
  compact: boolean;
  /** One of the four wide tabs is open. */
  panelOpen: boolean;
  /** Text size in pixels. */
  textSize: number;
}

export interface FilesColumn {
  shown: boolean;
  /** There is no room for it beside the chat, so it lies over the chat's left edge. */
  over: boolean;
  /** It gave its room to the chat by itself, or it is a drawer: it shows only when called. */
  stepsAside: boolean;
  width: number;
  setWidth: (width: number) => void;
  setShown: (shown: boolean) => void;
  toggle: () => void;
}

export function useFilesColumn({ compact, panelOpen, textSize }: FilesColumnOptions): FilesColumn {
  const [away, setAway] = useState(readAway);
  const [width, setWidthState] = useState(readWidth);
  // Brought back by hand where it steps aside by itself, and the drawer of a compact layout
  const [called, setCalled] = useState(false);

  const roomWithPanel = !useNarrowerThan(ROOM_FOR_FILES_AND_PANEL, textSize);
  const room = !useNarrowerThan(ROOM_FOR_FILES, textSize);
  // A panel that was dragged wide gives way to the chat (ResizablePanels), so only its least width
  // counts here. In every window where Files stand by themselves that leaves the chat its own.
  const over = useNarrowerThan(CHAT_LEAST + width + (panelOpen ? PANEL_LEAST : AGENTS_WIDTH), textSize) && !compact;

  const stepsAside = compact || !room || (panelOpen && !roomWithPanel);
  // A panel that opens, a window that gets too narrow and a change of layout each put it away again
  const reason = `${compact} ${stepsAside} ${stepsAside && panelOpen}`;
  const [lastReason, setLastReason] = useState(reason);
  if (reason !== lastReason) {
    setLastReason(reason);
    // Closing the panel is no reason: what was brought back beside it stays
    const panelClosed = lastReason === `${compact} true true` && reason === `${compact} true false`;
    if (!panelClosed && called) setCalled(false);
  }

  const shown = stepsAside ? called : !away;

  const setShown = useCallback((next: boolean) => {
    if (stepsAside) {
      setCalled(next);
      return;
    }
    setAway(!next);
    store(AWAY_KEY, String(!next));
  }, [stepsAside]);
  const toggle = useCallback(() => setShown(!shown), [setShown, shown]);

  const setWidth = useCallback((next: number) => {
    const value = clampWidth(next);
    setWidthState(value);
    store(WIDTH_KEY, String(value));
  }, []);

  return { shown, over, stepsAside, width, setWidth, setShown, toggle };
}
