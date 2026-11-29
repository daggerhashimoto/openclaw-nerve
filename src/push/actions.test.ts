import { describe, expect, it, vi } from 'vitest';
import { clearCallIntentFromLocation, readCallIntentFromLocation, subscribeToPushActions } from './actions';

describe('subscribeToPushActions', () => {
  function container() {
    const listeners = new Set<EventListener>();
    return {
      listeners,
      target: {
        addEventListener: (_type: string, listener: EventListener) => listeners.add(listener),
        removeEventListener: (_type: string, listener: EventListener) => listeners.delete(listener),
      },
      emit: (data: unknown) => listeners.forEach((listener) => listener({ data } as MessageEvent)),
    };
  }

  it('delivers worker click messages and ignores other messages', () => {
    const { target, emit } = container();
    const handler = vi.fn();
    subscribeToPushActions(handler, target);

    const message = { type: 'nerve:push-action', action: 'answer', kind: 'call', tag: 'call:a', url: '/?call=a' };
    emit(message);
    emit({ type: 'SKIP_WAITING' });
    emit(null);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(message);
  });

  it('stops delivering after unsubscribe', () => {
    const { target, emit, listeners } = container();
    const handler = vi.fn();
    const stop = subscribeToPushActions(handler, target);

    stop();
    emit({ type: 'nerve:push-action', action: 'answer', kind: 'call', tag: 't', url: '/' });

    expect(listeners.size).toBe(0);
    expect(handler).not.toHaveBeenCalled();
  });

  it('is a no-op without a service worker container', () => {
    const stop = subscribeToPushActions(vi.fn(), undefined);
    expect(() => stop()).not.toThrow();
  });
});

describe('call intent in the URL', () => {
  it('reads and then clears ?call=&action= so a reload cannot answer twice', () => {
    window.history.replaceState(null, '', '/?call=abc&action=answer&view=chat#top');

    expect(readCallIntentFromLocation()).toEqual({ callId: 'abc', action: 'answer' });

    clearCallIntentFromLocation();

    expect(window.location.search).toBe('?view=chat');
    expect(window.location.hash).toBe('#top');
    expect(readCallIntentFromLocation()).toBeNull();
  });

  it('leaves a URL without a call untouched', () => {
    window.history.replaceState(null, '', '/?view=chat');
    const replace = vi.spyOn(window.history, 'replaceState');

    clearCallIntentFromLocation();

    expect(replace).not.toHaveBeenCalled();
    replace.mockRestore();
  });
});
