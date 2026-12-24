/**
 * Where the keyboard is on the Desk, and where it goes when what it was on leaves.
 *
 * After an action the focus goes on to the next item. An item that leaves by itself hands it to the one in
 * its place, so that the next key never lands on the bare page.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { giveKeys } from '@/lib/freshPress';
import { findNavItem, focusNavItem } from './triage';

const WORK = '[data-nav-group="work"] [data-nav-key]';

const visible = (el: HTMLElement) => !el.closest('.hidden, [aria-hidden="true"]');

function itemsIn(root: HTMLElement, selector: string): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(selector)].filter(visible);
}

/** Every item the keys walk over: what needs the operator first, then the rest from top to bottom. */
export function navItems(root: HTMLElement): HTMLElement[] {
  const work = itemsIn(root, WORK);
  return [...work, ...itemsIn(root, '[data-nav-key]').filter((el) => !work.includes(el))];
}

export function workKeys(root: HTMLElement | null): string[] {
  return root ? itemsIn(root, WORK).map((el) => el.dataset.navKey ?? '') : [];
}

export function focusedItem(): HTMLElement | null {
  return document.activeElement instanceof Element ? document.activeElement.closest<HTMLElement>('[data-nav-key]') : null;
}

/** The Desk takes the keys to another item by itself. The next key may still be meant for the one before. */
function goTo(root: HTMLElement, key: string): boolean {
  if (!focusNavItem(root, key)) return false;
  giveKeys(document.activeElement);
  return true;
}

interface FocusRequest {
  key?: string;
  /** Elements to fall back on, by id. */
  fallback: string[];
}

export function useBoardFocus(rootRef: RefObject<HTMLElement | null>, compact: boolean) {
  const request = useRef<FocusRequest | null>(null);
  // The item the focus was on, its place among those that need the operator (-1 outside), and among all
  const last = useRef<{ key: string; index: number; at: number } | null>(null);
  const [navKey, setNavKey] = useState<string | null>(null);
  const [keyboard, setKeyboard] = useState(false);
  const keyboardRef = useRef(keyboard);
  useLayoutEffect(() => { keyboardRef.current = keyboard; });

  useLayoutEffect(() => {
    const wanted = request.current;
    const before = compact ? null : last.current;
    const root = rootRef.current;
    if ((!wanted && !before) || !root) return;
    if (wanted) {
      request.current = null;
      if (wanted.key && goTo(root, wanted.key)) return;
      for (const id of wanted.fallback) {
        const el = document.getElementById(id);
        if (!el || !root.contains(el)) continue;
        el.focus();
        if (document.activeElement === el) return;
      }
      return;
    }
    if (!before || (document.activeElement && document.activeElement !== document.body)) return;
    const kept = findNavItem(root, before.key);
    const headless = kept && !kept.hasAttribute('data-nav-head') && !kept.querySelector('[data-nav-head]');
    if (kept && !headless) {
      // The same item drawn another way: the row that came up large
      focusNavItem(root, before.key);
      return;
    }
    last.current = null;
    const work = itemsIn(root, WORK);
    if (!kept && before.index >= 0 && work.length > 0) {
      const next = work[Math.min(before.index, work.length - 1)];
      if (next.dataset.navKey) goTo(root, next.dataset.navKey);
      return;
    }
    // The item now in its place, else the nearest one before it
    const all = itemsIn(root, '[data-nav-key]');
    const from = kept ? all.indexOf(kept) + 1 : Math.min(before.at, all.length);
    const moved = [...all.slice(from), ...all.slice(0, kept ? from - 1 : from).reverse()]
      .some((el) => Boolean(el.dataset.navKey) && goTo(root, el.dataset.navKey!));
    if (!moved && kept) last.current = before;
  });

  useEffect(() => {
    if (compact) {
      last.current = null;
      // eslint-disable-next-line react-hooks/set-state-in-effect -- a phone shows no keys, and has no item under them
      setNavKey(null);
      return;
    }
    const onFocusIn = (event: FocusEvent) => {
      const root = rootRef.current;
      const target = event.target instanceof Element ? event.target : null;
      const item = root && target && root.contains(target) ? target.closest<HTMLElement>('[data-nav-key]') : null;
      const key = item?.dataset.navKey ?? null;
      if (keyboardRef.current) setNavKey(key);
      last.current = root && item && key
        ? { key, index: itemsIn(root, WORK).indexOf(item), at: Math.max(0, itemsIn(root, '[data-nav-key]').indexOf(item)) }
        : null;
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, [compact, rootRef]);

  /** Moves the focus once the board has been drawn again. */
  const ask = useCallback((next: FocusRequest) => { request.current = next; }, []);
  const usedKeyboard = useCallback(() => {
    keyboardRef.current = true;
    setKeyboard(true);
    if (last.current?.key) setNavKey(last.current.key);
  }, []);
  const usedPointer = useCallback(() => {
    last.current = null;
    if (keyboardRef.current) setKeyboard(false);
  }, []);
  return { ask, usedKeyboard, usedPointer, keyboard: keyboard && !compact, hintKey: keyboard && !compact ? navKey : null };
}
