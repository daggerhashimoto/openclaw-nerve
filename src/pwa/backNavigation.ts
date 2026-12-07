/**
 * Android hardware back for a single-page app.
 *
 * A nested surface (drawer, dialog, lightbox, panel) registers a handler while it is
 * open. The navigator keeps one history guard entry alive while any handler is
 * registered: back pops that guard, the top handler closes its surface, and the guard
 * is put back for the next press. At the root no guard is kept, so back leaves the
 * PWA normally instead of being swallowed.
 *
 * Handlers are ordered by priority and then by registration order (the newest wins),
 * so a dialog opened from a drawer closes before the drawer.
 *
 * The Android app clears its WebView's back list once a page it starts over with (an
 * answer link, a reload) has loaded, then dispatches `nerve-android:history-cleared`. A
 * guard pushed before that went with the cleared list, so the navigator pushes it again.
 */

/** The key the guard entry carries in `history.state`. */
export const BACK_GUARD_STATE_KEY = '__nerveBackGuard';

/** The Android app cleared the WebView's back list (MainActivity.kt). */
export const HISTORY_CLEARED_EVENT = 'nerve-android:history-cleared';

export type BackHandler = () => void;

/** The little bit of `window` this module needs; tests pass a fake. */
export interface BackNavigationWindow {
  history: {
    readonly state: unknown;
    pushState(data: unknown, unused: string, url?: string | null): void;
    replaceState(data: unknown, unused: string, url?: string | null): void;
    back(): void;
  };
  addEventListener(type: 'popstate' | typeof HISTORY_CLEARED_EVENT, listener: () => void): void;
  removeEventListener(type: 'popstate' | typeof HISTORY_CLEARED_EVENT, listener: () => void): void;
}

export interface BackNavigator {
  /** Start listening for popstate. Idempotent. */
  attach(): void;
  /** Stop listening. Active handlers are left registered. */
  detach(): void;
  /**
   * Register a surface while it is open. Returns an unregister function; call it when
   * the surface closes by any means (button, Escape, backdrop, programmatic close).
   */
  register(onBack: BackHandler, priority?: number): () => void;
  /** Number of active handlers. Exposed for tests. */
  handlerCount(): number;
}

interface Entry {
  id: number;
  order: number;
  priority: number;
  onBack: BackHandler;
}

interface NavState {
  [BACK_GUARD_STATE_KEY]?: number;
}

/** Overlay surfaces close before an app view changes. */
export const BACK_PRIORITY_OVERLAY = 40;
/** An app view (Attention, Tasks) yields to Chat. */
export const BACK_PRIORITY_VIEW = 20;
/** A temporary return path such as returning to the Desk. */
export const BACK_PRIORITY_RETURN = 25;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isGuardEntry(state: unknown): boolean {
  return isRecord(state) && BACK_GUARD_STATE_KEY in state;
}

export function createBackNavigator(win: BackNavigationWindow): BackNavigator {
  let entries: Entry[] = [];
  let sequence = 0;
  let orderSequence = 0;
  let guardToken = 0;
  let guardActive = false;
  let suppressPops = 0;
  let attached = false;

  const onPopState = () => {
    if (suppressPops > 0) {
      suppressPops -= 1;
      // This is the traversal removeGuard queued. A handler may have registered (and
      // pushed a fresh guard) before it completed, so the entry it landed on may or may
      // not carry a guard. Once no removal is still in flight, make guardActive match
      // that entry, and put a guard back if handlers are registered without one.
      if (suppressPops === 0) {
        guardActive = isGuardEntry(win.history.state);
        if (attached && entries.length > 0) ensureGuard();
      }
      return;
    }

    // The guard entry has just been consumed.
    guardActive = false;

    const top = entries.reduce<Entry | null>((best, entry) => {
      if (!best) return entry;
      if (entry.priority !== best.priority) return entry.priority > best.priority ? entry : best;
      return entry.order > best.order ? entry : best;
    }, null);

    // No surface: the app is at its root, so let the browser leave.
    if (!top) return;

    try {
      top.onBack();
    } finally {
      // onBack usually closes the surface, but React removes it on the next commit.
      // Keep the guard while any handler is still registered; the last handler's
      // unregister removes it again.
      if (entries.length > 0) ensureGuard();
    }
  };

  // The Android app cleared the back list: the guard is now the only entry, so Back would
  // leave the app with a surface open. Turn that entry back into a plain one and push the
  // guard again on top of it.
  const onHistoryCleared = () => {
    if (entries.length === 0 || suppressPops > 0) return;
    if (isGuardEntry(win.history.state)) {
      const rest: Record<string, unknown> = { ...(win.history.state as Record<string, unknown>) };
      delete rest[BACK_GUARD_STATE_KEY];
      win.history.replaceState(rest, '');
    }
    guardActive = false;
    ensureGuard();
  };

  function ensureGuard() {
    if (guardActive) return;
    // After a reload on a guarded entry, history.state still carries the old guard while
    // this navigator starts with guardActive false. Adopt it rather than stacking a second
    // one, or back would remove only the second and leave the original behind. While a
    // removal traversal is in flight the state is the entry being left, so that case keeps
    // pushing and onPopState reconciles it.
    if (suppressPops === 0 && isGuardEntry(win.history.state)) {
      guardActive = true;
      return;
    }
    const current = isRecord(win.history.state) ? win.history.state : {};
    const next: NavState = { ...current, [BACK_GUARD_STATE_KEY]: ++guardToken };
    win.history.pushState(next, '');
    guardActive = true;
  }

  function removeGuard() {
    if (!guardActive) return;
    guardActive = false;
    suppressPops += 1;
    win.history.back();
  }

  function register(onBack: BackHandler, priority = BACK_PRIORITY_OVERLAY): () => void {
    const entry: Entry = { id: ++sequence, order: ++orderSequence, priority, onBack };
    entries = [...entries, entry];
    if (attached) ensureGuard();

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      entries = entries.filter((candidate) => candidate.id !== entry.id);
      if (attached && entries.length === 0) removeGuard();
    };
  }

  return {
    attach() {
      if (attached) return;
      attached = true;
      win.addEventListener('popstate', onPopState);
      win.addEventListener(HISTORY_CLEARED_EVENT, onHistoryCleared);
      // Child effects register before the provider's effect runs; give those handlers
      // their guard now that popstate is being watched.
      if (entries.length > 0) {
        ensureGuard();
        return;
      }
      // A reload or Android process restore can leave this navigator on a guard entry
      // with no surface open (the surface's React state is gone). Drop that orphaned
      // entry now; otherwise the first Back would pop it and do nothing at the root.
      if (suppressPops === 0 && isGuardEntry(win.history.state)) {
        guardActive = false;
        suppressPops += 1;
        win.history.back();
      }
    },
    detach() {
      if (!attached) return;
      attached = false;
      win.removeEventListener('popstate', onPopState);
      win.removeEventListener(HISTORY_CLEARED_EVENT, onHistoryCleared);
      // Do not leave a guard behind for the next page or a signed-out login screen.
      if (guardActive) {
        guardActive = false;
        win.history.back();
      }
    },
    register,
    handlerCount: () => entries.length,
  };
}
