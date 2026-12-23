import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type SyntheticEvent } from 'react';
import { useMinute } from '@/hooks/useMinute';
import type { ToastMessage } from '@/hooks/useToast';
import { formatDayClock } from '@/lib/timeWords';
import type { Memory } from '@/types';
import type { PanelTab } from '../sidePanelState';
import { panelLoadOf, type PanelLoad, type PanelSource } from './panelLoad';
import { openPageOf, setPageOf, watchPages } from './panelPages';
import type { LostConnection } from './useLostConnection';

/** Another part of the app asked for something in this tab. Each request has its own nonce. */
export interface PanelRequest {
  nonce: number;
  cronId?: string;
  memory?: { agent: string; item: Memory };
}

export interface PanelValue {
  tab: PanelTab;
  /** This tab is the one in view. While it is not, ask the server for nothing. */
  active: boolean;
  /** The panel is 940 or wider: the list and a page stand side by side. */
  wide: boolean;
  /** The panel under the top bar of a phone or a narrow window. */
  compact: boolean;
  lost: LostConnection;
  /** Says something at the foot of the panel, for 6 seconds, with Undo where there is a way back. */
  tell: (toast: ToastMessage) => void;
  /** What was asked for since the panel opened. It stays until the next request; go by its nonce. */
  request: PanelRequest | null;
}

const CONNECTED: LostConnection = { since: null, trying: false, tryNow: () => {} };

/** Without a panel around it (a test) a tab is in view, connected and narrow. */
export const PanelContext = createContext<PanelValue>({
  tab: 'agents', active: true, wide: false, compact: false, lost: CONNECTED, tell: () => {}, request: null,
});

export function usePanel(): PanelValue {
  return useContext(PanelContext);
}

/** Whether this part of the panel is on screen: its tab is, and no page lies over it. */
export const ShownContext = createContext(true);

/** Nothing is said about a load that takes less than this. */
export const QUIET_LOAD_MS = 300;

function useSlow(waiting: boolean): boolean {
  const [slow, setSlow] = useState(false);
  if (!waiting && slow) setSlow(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setSlow(true), QUIET_LOAD_MS);
    return () => clearTimeout(timer);
  }, [waiting]);
  return waiting && slow;
}

/** Which state a tab is in. Give the result to PanelLead, and draw the content while it is `readable`. */
export function usePanelLoad(source: PanelSource): PanelLoad {
  const { lost, active } = usePanel();
  const now = useMinute();
  const failed = source.error !== undefined && source.error !== null && source.error !== '';
  const slow = useSlow(active && source.offered !== false && !source.known && !failed);
  const cutSince = lost.since === null ? null : formatDayClock(lost.since, now);
  return panelLoadOf(source, { cutSince, trying: lost.trying, slow });
}

/**
 * For every control that would change something. Without a connection it is dimmed, and pressing it
 * says so and does nothing: `<Button {...changes} onClick={run}>`.
 */
export function useChanges(): { 'data-changes': ''; 'aria-disabled'?: true } {
  const cut = usePanel().lost.since !== null;
  return useMemo(() => ({ 'data-changes': '', ...(cut ? { 'aria-disabled': true as const } : {}) }), [cut]);
}

export interface PanelPage {
  /** The page that was opened, or null for the list. */
  id: string | null;
  /** The page to draw: the open one, or `first` where a page always stands beside the list. */
  shown: string | null;
  /** Opens a page. Hand it the event of the press, and the focus goes along with the keyboard. */
  open: (id: string, event?: SyntheticEvent | { detail: number }) => void;
  close: () => void;
  /** The page that was open last and how it was opened, for the way of the focus. */
  last: { readonly current: { id: string | null; byKeyboard: boolean } };
}

/**
 * The page of this tab. It is kept over a reload, and while another tab is in view.
 * `first` is the page for a panel wide enough for both: the first in the list, or the one that needs you.
 */
export function usePanelPage(first: string | null = null): PanelPage {
  const { tab, wide } = usePanel();
  const id = useSyncExternalStore(watchPages, () => openPageOf(tab), () => null);
  const last = useRef<{ id: string | null; byKeyboard: boolean }>({ id, byKeyboard: false });
  useLayoutEffect(() => {
    if (id !== null) last.current.id = id;
  }, [id]);
  const open = useCallback((next: string, event?: SyntheticEvent | { detail: number }) => {
    // A press by Enter or Space is a click without a pointer
    const detail = event && ('detail' in event ? event.detail : (event.nativeEvent as UIEvent).detail);
    last.current = { id: next, byKeyboard: detail === 0 };
    setPageOf(tab, next);
  }, [tab]);
  const close = useCallback(() => setPageOf(tab, null), [tab]);
  const shown = id ?? (wide ? first : null);
  return useMemo(() => ({ id, shown, open, close, last }), [id, shown, open, close]);
}
