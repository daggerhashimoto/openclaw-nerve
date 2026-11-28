import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getInstallState,
  initInstallPrompt,
  isIosDevice,
  isStandaloneDisplay,
  promptInstall,
} from './install';

type PromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
};

function makePromptEvent(outcome: 'accepted' | 'dismissed' = 'accepted'): PromptEvent {
  const event = new Event('beforeinstallprompt') as PromptEvent;
  Object.assign(event, {
    prompt: vi.fn().mockResolvedValue(undefined),
    userChoice: Promise.resolve({ outcome }),
  });
  return event;
}

const cleanups: Array<() => void> = [];

function start(): () => void {
  const cleanup = initInstallPrompt();
  cleanups.push(cleanup);
  return cleanup;
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.restoreAllMocks();
});

describe('isIosDevice', () => {
  it('detects iPhone and iPad user agents', () => {
    expect(isIosDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)')).toBe(true);
    expect(isIosDevice('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)')).toBe(true);
  });

  it('detects iPadOS reporting a desktop Mac user agent', () => {
    expect(isIosDevice('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5)).toBe(true);
    expect(isIosDevice('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 0)).toBe(false);
  });

  it('does not treat Android or desktop as iOS', () => {
    expect(isIosDevice('Mozilla/5.0 (Linux; Android 14; Pixel 8)')).toBe(false);
    expect(isIosDevice('Mozilla/5.0 (X11; Linux x86_64)')).toBe(false);
  });
});

describe('isStandaloneDisplay', () => {
  it('reads the iOS navigator.standalone flag', () => {
    const win = {
      navigator: { standalone: true },
      matchMedia: () => ({ matches: false }),
    } as unknown as Window;
    expect(isStandaloneDisplay(win)).toBe(true);
  });

  it('reads display-mode: standalone', () => {
    const win = {
      navigator: {},
      matchMedia: (query: string) => ({ matches: query === '(display-mode: standalone)' }),
    } as unknown as Window;
    expect(isStandaloneDisplay(win)).toBe(true);
  });
});

describe('install prompt store', () => {
  it('captures beforeinstallprompt and exposes the prompt state', () => {
    start();
    expect(getInstallState()).toEqual({ mode: 'unavailable' });

    window.dispatchEvent(makePromptEvent());

    expect(getInstallState()).toEqual({ mode: 'prompt' });
  });

  it('uses the browser prompt once and hides after acceptance', async () => {
    start();
    const event = makePromptEvent('accepted');
    window.dispatchEvent(event);

    await expect(promptInstall()).resolves.toBe('accepted');

    expect(event.prompt).toHaveBeenCalledTimes(1);
    expect(getInstallState()).toEqual({ mode: 'installed' });
    await expect(promptInstall()).resolves.toBe('unavailable');
  });

  it('reports a dismissed prompt', async () => {
    start();
    window.dispatchEvent(makePromptEvent('dismissed'));

    await expect(promptInstall()).resolves.toBe('dismissed');
    // The event is one-shot; with no prompt left the state falls back.
    expect(getInstallState()).toEqual({ mode: 'unavailable' });
  });

  it('hides the prompt after appinstalled', () => {
    start();
    window.dispatchEvent(makePromptEvent());
    expect(getInstallState()).toEqual({ mode: 'prompt' });

    window.dispatchEvent(new Event('appinstalled'));

    expect(getInstallState()).toEqual({ mode: 'installed' });
  });

  it('offers iOS guidance when no prompt API exists', () => {
    const original = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');
    Object.defineProperty(window.navigator, 'userAgent', {
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
      configurable: true,
    });

    try {
      start();
      expect(getInstallState()).toEqual({ mode: 'ios-guidance' });
    } finally {
      cleanups.pop()?.();
      if (original) Object.defineProperty(window.navigator, 'userAgent', original);
    }
  });
});
