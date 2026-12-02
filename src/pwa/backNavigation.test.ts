import { describe, expect, it, vi } from 'vitest';
import {
  BACK_GUARD_STATE_KEY,
  HISTORY_CLEARED_EVENT,
  createBackNavigator,
  type BackNavigationWindow,
} from './backNavigation';

interface FakeHistoryEntry {
  state: unknown;
}

/**
 * How `history.back()` completes. A browser traverses asynchronously, so a pushState can
 * land between the call and its popstate:
 * - `sync`: the traversal and its popstate happen inside `back()` (simplest model).
 * - `queued-target`: the target entry is fixed when `back()` is called, then `flush()`
 *   traverses to it.
 * - `queued-delta`: `flush()` steps one entry back from wherever history is then.
 */
type Traversal = 'sync' | 'queued-target' | 'queued-delta';

function createFakeWindow({
  traversal = 'sync',
  restoredGuard = false,
}: { traversal?: Traversal; restoredGuard?: boolean } = {}) {
  // A reload on a guarded entry: the base entry sits below a guard that history restored.
  const entries: FakeHistoryEntry[] = restoredGuard
    ? [{ state: null }, { state: { [BACK_GUARD_STATE_KEY]: 7 } }]
    : [{ state: null }];
  let index = restoredGuard ? 1 : 0;
  let exited = false;
  const listeners = new Set<() => void>();
  const clearedListeners = new Set<() => void>();
  const queued: Array<() => void> = [];

  const traverseTo = (target: number) => {
    if (target < 0) {
      // Back from the first entry leaves the page.
      exited = true;
      return;
    }
    index = target;
    for (const listener of listeners) listener();
  };

  const history = {
    get state() {
      return entries[index]?.state ?? null;
    },
    pushState(data: unknown) {
      entries.splice(index + 1);
      entries.push({ state: data });
      index += 1;
    },
    replaceState(data: unknown) {
      entries[index] = { state: data };
    },
    back() {
      if (traversal === 'sync') {
        traverseTo(index - 1);
      } else if (traversal === 'queued-target') {
        const target = index - 1;
        queued.push(() => traverseTo(target));
      } else {
        queued.push(() => traverseTo(index - 1));
      }
    },
  };

  /** Complete every queued traversal, in order. */
  const flush = () => {
    while (queued.length > 0) queued.shift()?.();
  };

  const win: BackNavigationWindow = {
    history,
    addEventListener(type, listener) {
      (type === HISTORY_CLEARED_EVENT ? clearedListeners : listeners).add(listener);
    },
    removeEventListener(type, listener) {
      (type === HISTORY_CLEARED_EVENT ? clearedListeners : listeners).delete(listener);
    },
  };

  return {
    win,
    history,
    flush,
    /** Press the hardware back button and let the traversal complete. */
    pressBack: () => {
      history.back();
      flush();
    },
    exited: () => exited,
    /** The Android app's WebView.clearHistory(): only the current entry is left. */
    clearHistory: () => {
      entries.splice(0, entries.length, entries[index]);
      index = 0;
    },
    /** The app dispatches this after clearing the back list. */
    dispatchHistoryCleared: () => {
      for (const listener of clearedListeners) listener();
    },
    depth: () => index,
    entries: () => entries,
    guard: () => {
      const state = entries[index]?.state;
      return typeof state === 'object' && state !== null && BACK_GUARD_STATE_KEY in state
        ? (state as Record<string, unknown>)[BACK_GUARD_STATE_KEY]
        : undefined;
    },
  };
}

describe('back navigator', () => {
  it('keeps one guard entry and closes the registered surface on back', () => {
    const fake = createFakeWindow();
    const nav = createBackNavigator(fake.win);
    nav.attach();

    expect(fake.depth()).toBe(0);
    const onBack = vi.fn();
    const unregister = nav.register(onBack);

    expect(fake.depth()).toBe(1);
    expect(fake.guard()).toBeDefined();

    // Android back: the browser pops the guard and fires popstate.
    fake.history.back();

    expect(onBack).toHaveBeenCalledTimes(1);
    expect(nav.handlerCount()).toBe(1);
    // The guard is put back for the next press while the surface still registers.
    expect(fake.depth()).toBe(1);

    unregister();
    expect(fake.depth()).toBe(0);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('removes the guard when a surface closes by its own button', () => {
    const fake = createFakeWindow();
    const nav = createBackNavigator(fake.win);
    nav.attach();

    const onBack = vi.fn();
    const unregister = nav.register(onBack);
    unregister();

    expect(fake.depth()).toBe(0);
    // Closing through the UI is not a back press.
    expect(onBack).not.toHaveBeenCalled();
  });

  it('does not swallow back at the root', () => {
    const fake = createFakeWindow();
    const nav = createBackNavigator(fake.win);
    nav.attach();

    // No surface is open, so there is no guard and the browser may leave.
    expect(fake.depth()).toBe(0);
    fake.history.back();
    expect(fake.depth()).toBe(0);
    expect(nav.handlerCount()).toBe(0);
  });

  it('drops a guard restored by a reload when no surface opens, so the first back exits', () => {
    const fake = createFakeWindow({ restoredGuard: true });
    const nav = createBackNavigator(fake.win);
    nav.attach();

    // The old surface is gone with the old React tree; its guard must not stay behind.
    expect(nav.handlerCount()).toBe(0);
    expect(fake.depth()).toBe(0);
    expect(fake.guard()).toBeUndefined();

    // At the root, the first hardware back leaves instead of being swallowed.
    fake.pressBack();
    expect(fake.exited()).toBe(true);
    expect(nav.handlerCount()).toBe(0);
  });

  it('closes a higher-priority surface before a lower-priority one', () => {
    const fake = createFakeWindow();
    const nav = createBackNavigator(fake.win);
    nav.attach();

    const viewBack = vi.fn();
    const overlayBack = vi.fn();
    const unregisterView = nav.register(viewBack, 20);
    const unregisterOverlay = nav.register(overlayBack, 40);

    fake.history.back();

    expect(overlayBack).toHaveBeenCalledTimes(1);
    expect(viewBack).not.toHaveBeenCalled();

    unregisterOverlay();
    fake.history.back();

    expect(viewBack).toHaveBeenCalledTimes(1);

    unregisterView();
    expect(fake.depth()).toBe(0);
  });

  it('closes the newest of two same-priority surfaces first', () => {
    const fake = createFakeWindow();
    const nav = createBackNavigator(fake.win);
    nav.attach();

    const first = vi.fn();
    const second = vi.fn();
    const unregisterFirst = nav.register(first);
    const unregisterSecond = nav.register(second);

    fake.history.back();
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();

    unregisterSecond();
    fake.history.back();
    expect(first).toHaveBeenCalledTimes(1);

    unregisterFirst();
    expect(fake.depth()).toBe(0);
  });

  it('gives a handler registered before attach its guard when attach runs', () => {
    const fake = createFakeWindow();
    const nav = createBackNavigator(fake.win);
    const onBack = vi.fn();
    const unregister = nav.register(onBack);

    expect(fake.depth()).toBe(0);
    nav.attach();
    expect(fake.depth()).toBe(1);

    fake.history.back();
    expect(onBack).toHaveBeenCalledTimes(1);

    unregister();
    expect(fake.depth()).toBe(0);
  });

  it('stops listening after detach', () => {
    const fake = createFakeWindow();
    const nav = createBackNavigator(fake.win);
    nav.attach();
    const onBack = vi.fn();
    const unregister = nav.register(onBack);

    nav.detach();
    expect(fake.depth()).toBe(0);
    fake.history.back();

    expect(onBack).not.toHaveBeenCalled();
    unregister();
    // Detached, a close leaves history alone instead of surprising another page.
    expect(fake.depth()).toBe(0);
  });

  it('re-arms the guard when a handler registers before the last removal traverses', () => {
    const fake = createFakeWindow({ traversal: 'queued-target' });
    const nav = createBackNavigator(fake.win);
    nav.attach();

    const first = vi.fn();
    const unregisterFirst = nav.register(first);
    expect(fake.depth()).toBe(1);

    // The last surface closes: its guard removal is queued, not yet traversed.
    unregisterFirst();
    // Another surface opens before that traversal completes and pushes its own guard.
    const second = vi.fn();
    const unregisterSecond = nav.register(second);

    // The queued traversal lands on the base entry, below both guards.
    fake.flush();

    // The navigator noticed and put a guard back for the open surface.
    expect(fake.depth()).toBe(1);
    expect(fake.guard()).toBeDefined();

    // The next back reaches the open surface instead of leaving the page.
    fake.pressBack();
    expect(fake.exited()).toBe(false);
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    expect(fake.guard()).toBeDefined();

    unregisterSecond();
    fake.flush();
    expect(fake.depth()).toBe(0);
    expect(fake.guard()).toBeUndefined();

    // At the root again, back leaves the PWA.
    fake.pressBack();
    expect(fake.exited()).toBe(true);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('keeps the guard it landed on when the removal traversal stops on a guard entry', () => {
    const fake = createFakeWindow({ traversal: 'queued-delta' });
    const nav = createBackNavigator(fake.win);
    nav.attach();

    const unregisterFirst = nav.register(vi.fn());
    unregisterFirst();
    const second = vi.fn();
    const unregisterSecond = nav.register(second);

    // This traversal steps back from the new guard onto the old one.
    fake.flush();
    expect(fake.guard()).toBeDefined();

    fake.pressBack();
    expect(fake.exited()).toBe(false);
    expect(second).toHaveBeenCalledTimes(1);
    expect(fake.guard()).toBeDefined();

    unregisterSecond();
    fake.flush();
    expect(fake.guard()).toBeUndefined();
  });

  it('adopts a guard restored by a reload instead of pushing a second one', () => {
    const fake = createFakeWindow({ restoredGuard: true });
    const nav = createBackNavigator(fake.win);
    const onBack = vi.fn();
    // Child effects register before the provider's attach effect runs.
    const unregister = nav.register(onBack);
    nav.attach();
    expect(fake.depth()).toBe(1);

    // The restored guard is the guard: no extra entry is pushed.
    expect(fake.depth()).toBe(1);
    expect(fake.entries()).toHaveLength(2);
    expect(fake.guard()).toBe(7);

    // Closing the surface removes that guard, so back then leaves the app.
    unregister();
    expect(fake.depth()).toBe(0);
    expect(fake.guard()).toBeUndefined();
    fake.pressBack();
    expect(fake.exited()).toBe(true);
    expect(onBack).not.toHaveBeenCalled();
  });

  it('closes the surface on back from a restored guard and re-arms for the next press', () => {
    const fake = createFakeWindow({ restoredGuard: true });
    const nav = createBackNavigator(fake.win);

    const onBack = vi.fn();
    const unregister = nav.register(onBack);
    nav.attach();
    expect(fake.depth()).toBe(1);
    expect(fake.guard()).toBe(7);

    fake.pressBack();
    expect(onBack).toHaveBeenCalledTimes(1);
    // The surface still registers, so a fresh guard sits above the base entry.
    expect(fake.depth()).toBe(1);
    expect(fake.guard()).toBeDefined();
    expect(fake.guard()).not.toBe(7);

    unregister();
    expect(fake.depth()).toBe(0);
    expect(fake.guard()).toBeUndefined();
    fake.pressBack();
    expect(fake.exited()).toBe(true);
  });

  it('still pushes a guard on a fresh entry that has none', () => {
    const fake = createFakeWindow();
    const nav = createBackNavigator(fake.win);
    nav.attach();
    nav.register(vi.fn());

    expect(fake.depth()).toBe(1);
    expect(fake.guard()).toBeDefined();
  });

  it('still removes the guard normally when traversals are asynchronous', () => {
    const fake = createFakeWindow({ traversal: 'queued-target' });
    const nav = createBackNavigator(fake.win);
    nav.attach();

    const onBack = vi.fn();
    const unregister = nav.register(onBack);
    fake.pressBack();
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(fake.depth()).toBe(1);

    unregister();
    fake.flush();
    expect(fake.depth()).toBe(0);
    expect(fake.guard()).toBeUndefined();
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  describe('after the Android app clears the back list', () => {
    it('pushes the guard again, so back closes the open surface instead of leaving the app', () => {
      const fake = createFakeWindow();
      const nav = createBackNavigator(fake.win);
      nav.attach();
      const onBack = vi.fn();
      const unregister = nav.register(onBack);

      // The answer-link load finished after the call screen registered its handler.
      fake.clearHistory();
      expect(fake.depth()).toBe(0);
      fake.dispatchHistoryCleared();

      expect(fake.depth()).toBe(1);
      expect(fake.guard()).toBeDefined();
      expect(fake.entries()[0].state).toEqual({});

      fake.pressBack();
      expect(onBack).toHaveBeenCalledTimes(1);
      expect(fake.exited()).toBe(false);
      expect(fake.depth()).toBe(1);

      // Closing the surface removes the guard, and the next back leaves the app.
      unregister();
      expect(fake.depth()).toBe(0);
      fake.pressBack();
      expect(fake.exited()).toBe(true);
    });

    it('keeps the rest of the cleared entry\'s state', () => {
      const fake = createFakeWindow();
      fake.history.replaceState({ view: 'chat' }, '');
      const nav = createBackNavigator(fake.win);
      nav.attach();
      nav.register(vi.fn());
      fake.clearHistory();
      fake.dispatchHistoryCleared();
      expect(fake.entries()[0].state).toEqual({ view: 'chat' });
      expect(fake.depth()).toBe(1);
    });

    it('does nothing at the root, so back still leaves the app', () => {
      const fake = createFakeWindow();
      const nav = createBackNavigator(fake.win);
      nav.attach();
      fake.clearHistory();
      fake.dispatchHistoryCleared();
      expect(fake.depth()).toBe(0);
      fake.pressBack();
      expect(fake.exited()).toBe(true);
    });

    it('stops listening after detach', () => {
      const fake = createFakeWindow();
      const nav = createBackNavigator(fake.win);
      nav.attach();
      nav.register(vi.fn());
      nav.detach();
      fake.clearHistory();
      fake.dispatchHistoryCleared();
      expect(fake.depth()).toBe(0);
    });
  });
});
