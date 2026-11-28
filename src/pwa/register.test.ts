import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getServiceWorkerStatus,
  registerServiceWorker,
  shouldRegisterServiceWorker,
} from './register';

afterEach(() => {
  Reflect.deleteProperty(navigator, 'serviceWorker');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('shouldRegisterServiceWorker', () => {
  it('requires a production build', () => {
    expect(shouldRegisterServiceWorker({ isProd: false, hasServiceWorker: true })).toBe(false);
  });

  it('requires service worker support', () => {
    expect(shouldRegisterServiceWorker({ isProd: true, hasServiceWorker: false })).toBe(false);
  });

  it('registers only when both hold', () => {
    expect(shouldRegisterServiceWorker({ isProd: true, hasServiceWorker: true })).toBe(true);
  });
});

describe('registerServiceWorker', () => {
  it('does not touch the browser API outside production', () => {
    const register = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'serviceWorker', {
      value: { register },
      configurable: true,
    });

    registerServiceWorker();

    expect(register).not.toHaveBeenCalled();
    expect(getServiceWorkerStatus()).toBe('idle');
  });
});
