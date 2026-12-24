/**
 * What the Now board shares with its items for triage: the one open composer (a Request changes
 * note or a Reply field) with every draft kept by item, the keyboard commands each item answers,
 * which item shows its keycap hints, and Undo. Items work without it (Today, tests): then each
 * keeps its own field state, as before.
 */

import { createContext, useCallback, useContext, useEffect, useRef, useSyncExternalStore } from 'react';
import type { ThreadSummary } from './useAttentionSummaries';

export type ComposerKind = 'note' | 'reply';

/** What a keyboard command asks of the focused item. */
export type ItemCommand = 'primary' | 'reject' | 'changes' | 'pause' | 'reply' | 'stop' | 'seen' | 'open' | 'toggle' | 'later' | 'chat';

/** Answers a command; false when the item has nothing for it. */
export type CommandHandler = (command: ItemCommand) => boolean;

export interface Composer {
  isOpen: (itemKey: string, kind: ComposerKind) => boolean;
  /** Opens one field and closes any other; drafts stay. `opener` gets focus back on close. */
  open: (itemKey: string, kind: ComposerKind, opener?: Element | null) => void;
  close: (itemKey: string, kind: ComposerKind, options?: { restoreFocus?: boolean }) => void;
  draft: (itemKey: string, kind: ComposerKind) => string;
  setDraft: (itemKey: string, kind: ComposerKind, text: string) => void;
  subscribe: (listener: () => void) => () => void;
  /** Subscribe only to changes affecting one (itemKey, kind) field. */
  subscribeField: (itemKey: string, kind: ComposerKind, listener: () => void) => () => void;
  version: () => number;
}

const idOf = (itemKey: string, kind: ComposerKind) => `${kind}\n${itemKey}`;

/** Finds an item on the board by its key, without building a selector from it. */
export function findNavItem(root: ParentNode | null | undefined, key: string): HTMLElement | null {
  if (!root) return null;
  for (const el of root.querySelectorAll<HTMLElement>('[data-nav-key]')) {
    if (el.dataset.navKey === key) return el;
  }
  return null;
}

/** Moves focus to an item's head (its toggle, or what stands large). */
export function focusNavItem(root: ParentNode | null | undefined, key: string): boolean {
  const item = findNavItem(root, key);
  const head = item?.querySelector<HTMLElement>('[data-nav-head]') ?? (item?.hasAttribute('data-nav-head') ? item : null);
  if (!head) return false;
  head.focus();
  return document.activeElement === head;
}

export function createComposer(fallbackFocus: (itemKey: string) => void = () => {}): Composer {
  let openId: string | null = null;
  let version = 0;
  const drafts = new Map<string, string>();
  const openers = new Map<string, Element>();
  const listeners = new Set<() => void>();
  const fieldListeners = new Map<string, Set<() => void>>();
  const notifyIds = (ids: Array<string | null>) => {
    version += 1;
    const called = new Set<() => void>();
    for (const id of ids) {
      if (!id) continue;
      const set = fieldListeners.get(id);
      if (!set) continue;
      for (const listener of set) {
        if (!called.has(listener)) {
          called.add(listener);
          listener();
        }
      }
    }
    for (const listener of listeners) {
      if (!called.has(listener)) listener();
    }
  };
  return {
    isOpen: (itemKey, kind) => openId === idOf(itemKey, kind),
    open: (itemKey, kind, opener) => {
      const id = idOf(itemKey, kind);
      if (opener) openers.set(id, opener);
      if (openId === id) return;
      const prev = openId;
      openId = id;
      notifyIds([prev, id]);
    },
    close: (itemKey, kind, { restoreFocus = true } = {}) => {
      const id = idOf(itemKey, kind);
      if (openId !== id) return;
      openId = null;
      const opener = openers.get(id);
      openers.delete(id);
      // Focus goes back before the field unmounts, so it never drops to the page.
      if (restoreFocus) {
        if (opener instanceof HTMLElement && opener.isConnected &&
            !opener.matches(':disabled') && !opener.closest('[hidden], [inert]')) {
          opener.focus();
        } else {
          fallbackFocus(itemKey);
        }
      }
      notifyIds([id]);
    },
    draft: (itemKey, kind) => drafts.get(idOf(itemKey, kind)) ?? '',
    setDraft: (itemKey, kind, text) => {
      const id = idOf(itemKey, kind);
      if ((drafts.get(id) ?? '') === text) return;
      if (text) drafts.set(id, text);
      else drafts.delete(id);
      notifyIds([id]);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    subscribeField: (itemKey, kind, listener) => {
      const id = idOf(itemKey, kind);
      let set = fieldListeners.get(id);
      if (!set) {
        set = new Set();
        fieldListeners.set(id, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set && set.size === 0) fieldListeners.delete(id);
      };
    },
    version: () => version,
  };
}

export interface LaterMenuStore {
  isOpen: (itemKey: string) => boolean;
  setOpen: (itemKey: string, open: boolean) => void;
  subscribeKey: (itemKey: string, listener: () => void) => () => void;
}

export function createLaterMenuStore(): LaterMenuStore {
  let openKey: string | null = null;
  const keyListeners = new Map<string, Set<() => void>>();
  const notify = (keys: Array<string | null>) => {
    for (const k of keys) {
      if (!k) continue;
      const set = keyListeners.get(k);
      if (!set) continue;
      for (const listener of set) listener();
    }
  };
  return {
    isOpen: (itemKey) => openKey === itemKey,
    setOpen: (itemKey, open) => {
      const next = open ? itemKey : openKey === itemKey ? null : openKey;
      if (next === openKey) return;
      const prev = openKey;
      openKey = next;
      notify([prev, next]);
    },
    subscribeKey: (itemKey, listener) => {
      let set = keyListeners.get(itemKey);
      if (!set) {
        set = new Set();
        keyListeners.set(itemKey, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set && set.size === 0) keyListeners.delete(itemKey);
      };
    },
  };
}

export interface ExpandedStore {
  has: (key: string) => boolean;
  toggle: (key: string) => boolean;
  addAll: (keys: readonly string[]) => boolean;
  subscribeKey: (key: string, listener: () => void) => () => void;
}

export function createExpandedStore(): ExpandedStore {
  const openKeys = new Set<string>();
  const keyListeners = new Map<string, Set<() => void>>();
  const notifyKey = (key: string) => {
    const set = keyListeners.get(key);
    if (!set) return;
    for (const listener of set) listener();
  };
  return {
    has: (key) => openKeys.has(key),
    toggle: (key) => {
      const next = !openKeys.has(key);
      if (next) openKeys.add(key);
      else openKeys.delete(key);
      notifyKey(key);
      return next;
    },
    addAll: (keys) => {
      const added: string[] = [];
      for (const key of keys) {
        if (!openKeys.has(key)) {
          openKeys.add(key);
          added.push(key);
        }
      }
      for (const key of added) notifyKey(key);
      return added.length > 0;
    },
    subscribeKey: (key, listener) => {
      let set = keyListeners.get(key);
      if (!set) {
        set = new Set();
        keyListeners.set(key, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set && set.size === 0) keyListeners.delete(key);
      };
    },
  };
}

export interface Triage {
  composer: Composer;
  laterMenu?: LaterMenuStore;
  expanded?: ExpandedStore;
  /** Reads the latest thread summary for an expanded row without forcing a parent re-render. */
  readSummary?: (sessionKey: string) => { summary?: ThreadSummary; awaited: boolean };
  /** Registers the commands an item answers while it is on the board. */
  register: (key: string, handler: CommandHandler) => () => void;
  /** The item whose keycap hints show (the one the keyboard is on), or null. */
  hintKey: string | null;
  /** The keyboard is in use, so the keys may show. */
  hints: boolean;
  /** Takes back the action waiting on `key`, or the latest one. */
  undo: (key?: string) => void;
}

const TriageContext = createContext<Triage | null>(null);
export const TriageProvider = TriageContext.Provider;

export function useTriage(): Triage | null {
  return useContext(TriageContext);
}

const noSubscribe = () => () => {};

/**
 * One field's open state and draft. With the board's composer, opening it closes any other
 * field and the draft survives closing; without it, the caller's own state is used.
 */
export function useComposerField(itemKey: string, kind: ComposerKind) {
  const composer = useTriage()?.composer ?? null;
  const subscribe = useCallback(
    (listener: () => void) => (composer ? composer.subscribeField(itemKey, kind, listener) : () => {}),
    [composer, itemKey, kind],
  );
  useSyncExternalStore(
    composer ? subscribe : noSubscribe,
    () => (composer ? `${composer.isOpen(itemKey, kind) ? '1' : '0'}:${composer.draft(itemKey, kind)}` : ''),
  );
  return composer
    ? {
      managed: true as const,
      open: composer.isOpen(itemKey, kind),
      draft: composer.draft(itemKey, kind),
      setOpen: (value: boolean, opener?: Element | null, restoreFocus = true) => {
        if (value) composer.open(itemKey, kind, opener ?? document.activeElement);
        else composer.close(itemKey, kind, { restoreFocus });
      },
      setDraft: (text: string) => composer.setDraft(itemKey, kind, text),
    }
    : null;
}

/** Registers an item's command handler, always calling the latest one. An empty key registers nothing. */
export function useItemCommands(key: string, handler: CommandHandler) {
  const triage = useTriage();
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  const register = triage?.register;
  useEffect(() => {
    if (!register || !key) return;
    return register(key, (command) => ref.current(command));
  }, [register, key]);
}

/** The item shows its keycap hints. */
export function useLaterMenuOpen(itemKey: string | undefined, fallbackOpen: boolean): boolean {
  const store = useTriage()?.laterMenu ?? null;
  const subscribe = useCallback(
    (listener: () => void) => (store && itemKey ? store.subscribeKey(itemKey, listener) : () => {}),
    [store, itemKey],
  );
  return useSyncExternalStore(
    store && itemKey ? subscribe : noSubscribe,
    () => (store && itemKey ? store.isOpen(itemKey) : fallbackOpen),
  );
}

export function useExpandedKey(key: string | undefined, fallbackOpen: boolean): boolean {
  const store = useTriage()?.expanded ?? null;
  const subscribe = useCallback(
    (listener: () => void) => (store && key ? store.subscribeKey(key, listener) : () => {}),
    [store, key],
  );
  return useSyncExternalStore(
    store && key ? subscribe : noSubscribe,
    () => (store && key ? store.has(key) : fallbackOpen),
  );
}

export function useHints(key: string | undefined): boolean {
  const triage = useTriage();
  return Boolean(key && triage?.hintKey === key);
}

/**
 * Escape inside a field, heard on the window in the capture phase, before anything else on the
 * page. The field also carries data-owns-escape, so App's own Escape shortcut stands down for it.
 */
export function useEscapeWithin(ref: React.RefObject<HTMLElement | null>, onEscape: () => void, enabled = true) {
  const latest = useRef(onEscape);
  useEffect(() => {
    latest.current = onEscape;
  });
  useEffect(() => {
    if (!enabled) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const target = event.target;
      if (target instanceof Node && ref.current?.contains(target)) latest.current();
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [ref, enabled]);
}
