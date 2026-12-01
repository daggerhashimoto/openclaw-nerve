import { describe, expect, it, vi } from 'vitest';
import {
  BACK_GUARD_STATE_KEY,
  createBackNavigator,
  type BackNavigationWindow,
} from './backNavigation';

interface FakeHistoryEntry {
  state: unknown;
}

function createFakeWindow() {
  const entries: FakeHistoryEntry[] = [{ state: null }];
  let index = 0;
  const listeners = new Set<() => void>();

  const history = {
    get state() {
      return entries[index]?.state ?? null;
    },
    pushState(data: unknown) {
      entries.splice(index + 1);
      entries.push({ state: data });
      index += 1;
    },
    back() {
      if (index === 0) return;
      index -= 1;
      for (const listener of listeners) listener();
    },
  };

  const win: BackNavigationWindow = {
    history,
    addEventListener(type, listener) {
      if (type === 'popstate') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'popstate') listeners.delete(listener);
    },
  };

  return {
    win,
    history,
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

  it('stops listening after detach', () => {    const fake = createFakeWindow();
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
});
