/**
 * Which Today sections are open, remembered per browser and per layout (desktop or phone). Only a
 * section the operator toggled is stored; the rest follow the defaults: Failing, Chats and Done
 * open everywhere (on phones Done is what landed today, at the foot of the one scroll), and
 * Earlier today folded. Storage that cannot be read or written leaves the defaults in place.
 */

import { useCallback, useState } from 'react';

export type TodaySection = 'failing' | 'chats' | 'done' | 'earlier';
type Layout = 'desk' | 'phone';
type Stored = Partial<Record<Layout, Partial<Record<TodaySection, boolean>>>>;

export const TODAY_SECTIONS_KEY = 'nerve:attention:today:sections';

export function defaultSections(): Record<TodaySection, boolean> {
  return { failing: true, chats: true, done: true, earlier: false };
}

function readStored(): Stored {
  try {
    const raw = localStorage.getItem(TODAY_SECTIONS_KEY);
    const parsed = raw ? JSON.parse(raw) as unknown : null;
    return parsed && typeof parsed === 'object' ? parsed as Stored : {};
  } catch {
    return {};
  }
}

export function readSections(compact: boolean): Record<TodaySection, boolean> {
  const stored = readStored()[compact ? 'phone' : 'desk'] ?? {};
  const defaults = defaultSections();
  return {
    failing: typeof stored.failing === 'boolean' ? stored.failing : defaults.failing,
    chats: typeof stored.chats === 'boolean' ? stored.chats : defaults.chats,
    done: typeof stored.done === 'boolean' ? stored.done : defaults.done,
    earlier: typeof stored.earlier === 'boolean' ? stored.earlier : defaults.earlier,
  };
}

export function writeSection(compact: boolean, section: TodaySection, open: boolean): void {
  try {
    const stored = readStored();
    const layout = compact ? 'phone' : 'desk';
    stored[layout] = { ...stored[layout], [section]: open };
    localStorage.setItem(TODAY_SECTIONS_KEY, JSON.stringify(stored));
  } catch {
    // Not remembered; the section still opens or closes.
  }
}

/** Open sections for the current layout; `set` remembers the operator's choice. */
export function useTodaySections(compact: boolean) {
  const [state, setState] = useState(() => ({ compact, open: readSections(compact) }));
  // A layout change (desktop to phone) reads that layout's own choice.
  const current = state.compact === compact ? state.open : readSections(compact);
  if (state.compact !== compact) setState({ compact, open: current });

  const set = useCallback((section: TodaySection, open: boolean) => {
    writeSection(compact, section, open);
    // Functional, so two sections set in one handler both stick.
    setState((prev) => {
      const base = prev.compact === compact ? prev.open : readSections(compact);
      return { compact, open: { ...base, [section]: open } };
    });
  }, [compact]);
  const toggle = useCallback((section: TodaySection) => {
    setState((prev) => {
      const base = prev.compact === compact ? prev.open : readSections(compact);
      const nextOpen = !base[section];
      writeSection(compact, section, nextOpen);
      return { compact, open: { ...base, [section]: nextOpen } };
    });
  }, [compact]);
  return { open: current, set, toggle };
}
