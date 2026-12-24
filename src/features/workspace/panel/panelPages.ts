/**
 * Which page stands open in each tab. It is kept for this window, so it survives a reload, a look at
 * another tab, and the moments when the panel itself is gone (a canvas preview, the phone's menu).
 */
import type { PanelTab } from '../sidePanelState';

const KEY = 'nerve-panel-page:';

const pages = new Map<PanelTab, string | null>();
const listeners = new Set<() => void>();

export function openPageOf(tab: PanelTab): string | null {
  const known = pages.get(tab);
  if (known !== undefined) return known;
  let stored: string | null = null;
  try {
    stored = sessionStorage.getItem(KEY + tab);
  } catch {
    /* ignore storage errors */
  }
  pages.set(tab, stored || null);
  return stored || null;
}

export function setPageOf(tab: PanelTab, id: string | null): void {
  if (openPageOf(tab) === id) return;
  pages.set(tab, id);
  try {
    if (id === null) sessionStorage.removeItem(KEY + tab);
    else sessionStorage.setItem(KEY + tab, id);
  } catch {
    /* ignore storage errors */
  }
  for (const listener of listeners) listener();
}

export function watchPages(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Read what is stored again (tests). */
export function resetPages(): void {
  pages.clear();
  for (const listener of listeners) listener();
}
