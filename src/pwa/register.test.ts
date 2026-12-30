import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

type Listener = (event: Record<string, unknown>) => void;

interface FakeWaitingWorker {
  state: string;
  addEventListener: ReturnType<typeof vi.fn>;
  fireState: (state: string) => void;
}

const fakes = vi.hoisted(() => ({
  reload: vi.fn(),
  instances: [] as Array<{
    listeners: Map<string, Listener>;
    messageSkipWaiting: () => void;
    registration: { waiting: unknown; update: () => Promise<void> };
  }>,
}));

vi.mock('./reload', () => ({ reloadPage: fakes.reload }));

vi.mock('workbox-window', () => ({
  Workbox: class {
    listeners = new Map<string, Listener>();
    messageSkipWaiting = vi.fn();
    registration = { waiting: null as unknown, update: vi.fn().mockResolvedValue(undefined) };
    constructor() {
      fakes.instances.push(this);
    }
    addEventListener(type: string, listener: Listener) {
      this.listeners.set(type, listener);
    }
    register() {
      return Promise.resolve(this.registration);
    }
  },
}));

function makeWaitingWorker(): FakeWaitingWorker {
  let handler: (() => void) | null = null;
  const worker: FakeWaitingWorker = {
    state: 'installed',
    addEventListener: vi.fn((_type: string, listener: () => void) => {
      handler = listener;
    }),
    fireState(state: string) {
      worker.state = state;
      handler?.();
    },
  };
  return worker;
}

// Each test loads a fresh module; drop its window listener so earlier
// instances (and their state) cannot answer later events.
const preloadListeners: EventListener[] = [];

function trackPreloadListeners(): void {
  const addEventListener = window.addEventListener.bind(window);
  vi.spyOn(window, 'addEventListener').mockImplementation(((
    type: string,
    listener: EventListener,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (type === 'vite:preloadError') preloadListeners.push(listener);
    addEventListener(type, listener, options);
  }) as typeof window.addEventListener);
}

function dropPreloadListeners(): void {
  preloadListeners.splice(0).forEach((listener) =>
    window.removeEventListener('vite:preloadError', listener),
  );
}

describe('update flow', () => {
  const reload = fakes.reload;

  beforeEach(() => {
    fakes.instances.length = 0;
    trackPreloadListeners();
    reload.mockClear();
    vi.resetModules();
    vi.stubEnv('PROD', true);
    Object.defineProperty(navigator, 'serviceWorker', {
      value: { controller: { scriptURL: '/sw.js' } },
      configurable: true,
    });
  });

  afterEach(() => {
    dropPreloadListeners();
    vi.unstubAllEnvs();
  });

  async function boot() {
    const mod = await import('./register');
    mod.registerServiceWorker();
    const wb = fakes.instances[0];
    await Promise.resolve();
    await Promise.resolve();
    return { mod, wb };
  }

  it('reloads once when the operator accepts and the new worker takes control', async () => {
    const { mod, wb } = await boot();
    wb.registration.waiting = makeWaitingWorker();
    wb.listeners.get('waiting')?.({});
    expect(mod.getServiceWorkerStatus()).toBe('update-available');

    mod.applyServiceWorkerUpdate();
    expect(mod.getServiceWorkerStatus()).toBe('applying');
    expect(wb.messageSkipWaiting).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();

    wb.listeners.get('controlling')?.({ isUpdate: true });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('keeps Reload working after another window activated the update', async () => {
    const { mod, wb } = await boot();
    wb.registration.waiting = makeWaitingWorker();
    wb.listeners.get('waiting')?.({});

    // Another window accepted: the new worker now controls this tab and no
    // worker is waiting any more. This tab must not reload on its own.
    wb.registration.waiting = null;
    wb.listeners.get('controlling')?.({ isUpdate: true });
    expect(reload).not.toHaveBeenCalled();
    expect(mod.getServiceWorkerStatus()).toBe('update-available');

    mod.applyServiceWorkerUpdate();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(wb.messageSkipWaiting).not.toHaveBeenCalled();
  });

  it('lets the operator try again after canceling navigation on a dirty editor', async () => {
    const { mod, wb } = await boot();
    wb.registration.waiting = makeWaitingWorker();
    wb.listeners.get('waiting')?.({});
    mod.applyServiceWorkerUpdate();
    wb.registration.waiting = null;
    wb.listeners.get('controlling')?.({ isUpdate: true });
    expect(mod.getServiceWorkerStatus()).toBe('update-available');
    mod.applyServiceWorkerUpdate();
    expect(reload).toHaveBeenCalledTimes(2);
    expect(wb.messageSkipWaiting).toHaveBeenCalledOnce();
  });

  it('reloads an uncontrolled page when the accepted worker activates', async () => {
    Object.defineProperty(navigator, 'serviceWorker', {
      value: { controller: null },
      configurable: true,
    });
    const { mod, wb } = await boot();
    const waiting = makeWaitingWorker();
    wb.registration.waiting = waiting;
    wb.listeners.get('waiting')?.({});

    mod.applyServiceWorkerUpdate();
    expect(wb.messageSkipWaiting).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();

    waiting.fireState('activating');
    expect(reload).not.toHaveBeenCalled();
    waiting.fireState('activated');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not watch the worker on a controlled page, which reloads on controlling', async () => {
    const { mod, wb } = await boot();
    const waiting = makeWaitingWorker();
    wb.registration.waiting = waiting;
    wb.listeners.get('waiting')?.({});

    mod.applyServiceWorkerUpdate();
    expect(waiting.addEventListener).not.toHaveBeenCalled();
  });

  it('reloads on a missing chunk only after the new worker replaced this build', async () => {
    const { wb } = await boot();

    // Offline or flaky chunk fetch while the build is current: no reload.
    window.dispatchEvent(new Event('vite:preloadError'));
    expect(reload).not.toHaveBeenCalled();

    wb.registration.waiting = null;
    wb.listeners.get('controlling')?.({ isUpdate: true });
    window.dispatchEvent(new Event('vite:preloadError'));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

// Each app appends its own marker to the user agent of its web view.
describe.each([
  [
    'Android',
    'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36 NerveAndroid/0.1.2',
  ],
  [
    'macOS',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Nerve/1.0.1 Chrome/150.0.0.0 Electron/45.8.2 Safari/537.36 NerveDesktop/1.0.1',
  ],
])('inside the Nerve %s app', (_name, APP_USER_AGENT) => {
  beforeEach(() => {
    fakes.instances.length = 0;
    trackPreloadListeners();
    fakes.reload.mockClear();
    sessionStorage.clear();
    vi.resetModules();
    vi.stubEnv('PROD', true);
    Object.defineProperty(navigator, 'userAgent', { value: APP_USER_AGENT, configurable: true });
  });

  afterEach(() => {
    dropPreloadListeners();
    Reflect.deleteProperty(navigator, 'userAgent');
    Reflect.deleteProperty(navigator, 'onLine');
    vi.unstubAllEnvs();
  });

  async function bootInApp(getRegistration: () => Promise<unknown>) {
    Object.defineProperty(navigator, 'serviceWorker', {
      value: { getRegistration },
      configurable: true,
    });
    const mod = await import('./register');
    mod.registerServiceWorker();
    return mod;
  }

  it('does not register the worker and removes one an earlier visit left', async () => {
    const unregister = vi.fn().mockResolvedValue(true);
    const getRegistration = vi.fn().mockResolvedValue({ unregister });

    const mod = await bootInApp(getRegistration);

    await vi.waitFor(() => expect(unregister).toHaveBeenCalledTimes(1));
    expect(getRegistration).toHaveBeenCalledWith('/');
    expect(fakes.instances).toHaveLength(0);
    expect(mod.getServiceWorkerStatus()).toBe('idle');
  });

  it('has nothing to remove on a first visit, and a failing lookup breaks nothing', async () => {
    await bootInApp(vi.fn().mockResolvedValue(undefined));
    await bootInApp(vi.fn().mockRejectedValue(new Error('storage blocked')));

    expect(fakes.instances).toHaveLength(0);
  });

  // After a Nerve update the server holds only the new build's chunks, and no
  // worker keeps the old ones, so the running page's next lazy view 404s.
  it('reloads onto the new build when a lazy chunk is missing, once', async () => {
    await bootInApp(vi.fn().mockResolvedValue(undefined));
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);

    window.dispatchEvent(new Event('vite:preloadError'));
    expect(fakes.reload).toHaveBeenCalledTimes(1);

    // The reloaded page fails again within the guard window: show the error
    // instead of looping.
    now.mockReturnValue(1_000_000 + 10_000);
    window.dispatchEvent(new Event('vite:preloadError'));
    expect(fakes.reload).toHaveBeenCalledTimes(1);

    // A later update recovers the same way.
    now.mockReturnValue(1_000_000 + 60_000);
    window.dispatchEvent(new Event('vite:preloadError'));
    expect(fakes.reload).toHaveBeenCalledTimes(2);
  });

  it('does not reload for a missing chunk while offline', async () => {
    await bootInApp(vi.fn().mockResolvedValue(undefined));
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });

    window.dispatchEvent(new Event('vite:preloadError'));
    expect(fakes.reload).not.toHaveBeenCalled();
  });
});

describe('in a browser without service workers', () => {
  // Plain http on a tailnet address: not a secure context, so no worker.
  beforeEach(() => {
    fakes.instances.length = 0;
    trackPreloadListeners();
    fakes.reload.mockClear();
    sessionStorage.clear();
    vi.resetModules();
    Reflect.deleteProperty(navigator, 'serviceWorker');
  });

  afterEach(() => {
    dropPreloadListeners();
    vi.unstubAllEnvs();
  });

  it('reloads onto the new build when a lazy chunk is missing', async () => {
    vi.stubEnv('PROD', true);
    const mod = await import('./register');
    mod.registerServiceWorker();

    window.dispatchEvent(new Event('vite:preloadError'));
    expect(fakes.reload).toHaveBeenCalledTimes(1);
    expect(fakes.instances).toHaveLength(0);
  });

  it('stays as it is when code fetched ahead of its use is missing, and reloads when a view needs it', async () => {
    vi.stubEnv('PROD', true);
    const mod = await import('./register');
    const { fetchAhead } = await import('./quietImport');
    mod.registerServiceWorker();

    await fetchAhead([async () => {
      window.dispatchEvent(new Event('vite:preloadError'));
      throw new Error('Failed to fetch dynamically imported module');
    }]);
    expect(fakes.reload).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('vite:preloadError'));
    expect(fakes.reload).toHaveBeenCalledTimes(1);
  });

  it('never reloads by itself while something that was typed stands on the page', async () => {
    vi.stubEnv('PROD', true);
    const mod = await import('./register');
    mod.registerServiceWorker();
    const box = document.body.appendChild(document.createElement('textarea'));
    const type = (text: string) => {
      box.value = text;
      box.dispatchEvent(new Event('input', { bubbles: true }));
    };

    type('A long message');
    window.dispatchEvent(new Event('vite:preloadError'));
    expect(fakes.reload).not.toHaveBeenCalled();

    // Sent: the box is empty again
    type('');
    window.dispatchEvent(new Event('vite:preloadError'));
    expect(fakes.reload).toHaveBeenCalledTimes(1);
    box.remove();
  });

  it('leaves the dev server alone', async () => {
    const mod = await import('./register');
    mod.registerServiceWorker();

    window.dispatchEvent(new Event('vite:preloadError'));
    expect(fakes.reload).not.toHaveBeenCalled();
  });
});
