/**
 * Service-worker registration and update state.
 *
 * Registered in production builds only. The worker waits after install; the
 * app surfaces "Update available" and applies it on Reload by posting
 * SKIP_WAITING (see docs/PWA.md). Registration never touches cookies, so
 * opening the installed app with a valid session keeps the operator signed in.
 */

import { Workbox } from 'workbox-window';

export type ServiceWorkerStatus = 'idle' | 'update-available' | 'applying';

const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

let status: ServiceWorkerStatus = 'idle';
let workbox: Workbox | null = null;

const listeners = new Set<() => void>();

function setStatus(next: ServiceWorkerStatus): void {
  if (status === next) return;
  status = next;
  listeners.forEach((listener) => listener());
}

export function getServiceWorkerStatus(): ServiceWorkerStatus {
  return status;
}

export function subscribeServiceWorkerStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export interface ServiceWorkerEnvironment {
  isProd: boolean;
  hasServiceWorker: boolean;
}

/**
 * The worker is a production artifact: dev serves modules through Vite and
 * has no `/sw.js`. Tests rely on this predicate to assert the guard.
 */
export function shouldRegisterServiceWorker(env: ServiceWorkerEnvironment): boolean {
  return env.isProd && env.hasServiceWorker;
}

/**
 * Registers `/sw.js` at scope `/` in production. Safe to call more than once.
 */
export function registerServiceWorker(): void {
  if (workbox) return;

  const hasServiceWorker =
    typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
  if (!shouldRegisterServiceWorker({ isProd: import.meta.env.PROD, hasServiceWorker })) {
    return;
  }

  const instance = new Workbox('/sw.js', { scope: '/' });
  workbox = instance;

  instance.addEventListener('waiting', () => setStatus('update-available'));

  instance.addEventListener('controlling', (event) => {
    // Only the operator's Reload may replace a running page. A plain load can
    // also report `isUpdate` when an active worker already controls the tab;
    // reloading there would loop.
    if (event.isUpdate && status === 'applying') {
      // One reload after the new worker takes control. The page that reloads
      // is served by the new precache, so shell and chunks stay in one build.
      window.location.reload();
    } else if (!event.isUpdate) {
      setStatus('idle');
    }
  });

  instance
    .register()
    .then((registration) => {
      if (!registration) return;

      const checkForUpdate = () => {
        registration.update().catch(() => {
          // Offline or the server is restarting; the next check will retry.
        });
      };

      window.setInterval(checkForUpdate, UPDATE_CHECK_INTERVAL_MS);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') checkForUpdate();
      });
    })
    .catch(() => {
      // A failed registration (insecure context, blocked storage) must not
      // break the app; it simply runs without offline support.
      workbox = null;
      setStatus('idle');
    });
}

/** Apply a waiting update: the page reloads on the worker's `controlling`. */
export function applyServiceWorkerUpdate(): void {
  if (!workbox) return;
  setStatus('applying');
  workbox.messageSkipWaiting();
}
