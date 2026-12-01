import { describe, expect, it, vi } from 'vitest';
import {
  readOnlineStatus,
  subscribeToOnlineStatus,
  type OnlineStatusNavigator,
} from './online';

function createFakeWindow() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    addEventListener(type: string, listener: () => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type: string, listener: () => void) {
      listeners.get(type)?.delete(listener);
    },
    emit(type: string) {
      for (const listener of listeners.get(type) ?? []) listener();
    },
    count: (type: string) => listeners.get(type)?.size ?? 0,
  };
}

describe('online status', () => {
  it('treats only an explicit offline navigator as offline', () => {
    expect(readOnlineStatus({ onLine: false })).toBe(false);
    expect(readOnlineStatus({ onLine: true })).toBe(true);
    expect(readOnlineStatus(undefined)).toBe(true);
  });

  it('reports both online and offline transitions and unsubscribes cleanly', () => {
    const fake = createFakeWindow();
    const nav: OnlineStatusNavigator = { onLine: true };
    const listener = vi.fn();

    const unsubscribe = subscribeToOnlineStatus(listener, fake, nav);
    expect(fake.count('online')).toBe(1);
    expect(fake.count('offline')).toBe(1);

    Object.defineProperty(nav, 'onLine', { configurable: true, value: false });
    fake.emit('offline');
    expect(listener).toHaveBeenLastCalledWith(false);

    Object.defineProperty(nav, 'onLine', { configurable: true, value: true });
    fake.emit('online');
    expect(listener).toHaveBeenLastCalledWith(true);

    unsubscribe();
    expect(fake.count('online')).toBe(0);
    expect(fake.count('offline')).toBe(0);
  });
});
