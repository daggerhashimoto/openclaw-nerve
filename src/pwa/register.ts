/**
 * Service-worker registration and update state.
 *
 * Registered in production builds only. The worker waits after install; the
 * app surfaces "Update available" and applies it on Reload by posting
 * SKIP_WAITING (see docs/PWA.md). Registration never touches cookies, so
 * opening the installed app with a valid session keeps the operator signed in.
 */

import { Workbox } from 'workbox-window';
import { isNerveAndroidApp } from './nerveAndroid';
import { isNerveDesktopApp } from './nerveDesktop';
import { readOnlineStatus } from './online';
import { isFetchingAhead } from './quietImport';
import { reloadPage } from './reload';
import { holdsTypedText, watchTypedText } from './typedText';

export type ServiceWorkerStatus = 'idle' | 'update-available' | 'applying';

const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const CHUNK_RELOAD_STORAGE_KEY = 'nerve:chunk-reload-at';
const CHUNK_RELOAD_GUARD_MS = 30_000;

let status: ServiceWorkerStatus = 'idle';
let workbox: Workbox | null = null;
let registration: ServiceWorkerRegistration | null = null;
// True once a newer worker took control of this tab. The page still
// runs the previous build, whose precache the new worker has dropped.
let buildReplaced = false;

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
 * A lazy chunk of the previous build can 404 once another window activated
 * the new worker (docs/PWA.md). Reload once so this window moves to the new
 * build. Gated on `buildReplaced` so an offline or flaky chunk fetch never
 * triggers a reload, and the flag resets with the reload, so it cannot loop.
 */
function recoverFromMissingChunk(): void {
  if (buildReplaced) reloadOntoNewBuild();
}

/** A reload nobody asked for must not cost what somebody has written, and code fetched ahead of its use can wait. */
function mayReloadUnasked(): boolean {
  return !isFetchingAhead() && !holdsTypedText();
}

function reloadAfterActivation(): void {
  // A dirty editor may veto navigation. The worker is already active, so the
  // remaining action in this document is a direct reload, even after Cancel.
  buildReplaced = true;
  setStatus('update-available');
  reloadPage();
}

/**
 * Without a worker nothing keeps the previous build's chunks: after a Nerve
 * update the server has only the new hashed names, so the running page's next
 * lazy view 404s. Reload once onto the new build. Not while offline, and at
 * most once in 30 seconds (the stamp survives the reload in sessionStorage),
 * so a chunk that keeps failing shows the error page instead of looping. Nor
 * while typed text stands on the page: the view that failed says so, and its
 * Try again or the operator's own reload come after the text is safe.
 */
function reloadOntoNewBuild(): void {
  if (!readOnlineStatus() || !mayReloadUnasked()) return;
  try {
    const last = Number(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY));
    if (last && Date.now() - last < CHUNK_RELOAD_GUARD_MS) return;
    window.sessionStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(Date.now()));
  } catch {
    // Without storage a second failure cannot be told apart from a loop.
    return;
  }
  reloadPage();
}

/** Production builds only: the dev server serves modules, not hashed chunks. */
function recoverWithoutWorker(): void {
  if (!import.meta.env.PROD) return;
  window.addEventListener('vite:preloadError', reloadOntoNewBuild);
}

/**
 * Registers `/sw.js` at scope `/` in production. Safe to call more than once.
 *
 * Not inside the Nerve Android or macOS app. Their offline handling is native:
 * a "Can't reach Nerve" screen shows when the page fails to load, but a worker
 * would answer a failed navigation with the web offline page and the screen
 * would never show. The apps need neither install, web push nor the update
 * prompt. A worker an earlier version registered is removed; the next
 * navigation goes to the network.
 */
export function registerServiceWorker(): void {
  if (workbox) return;
  watchTypedText();

  const hasServiceWorker =
    typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
  if (hasServiceWorker && (isNerveAndroidApp() || isNerveDesktopApp())) {
    navigator.serviceWorker
      .getRegistration('/')
      .then((existing) => existing?.unregister())
      .catch(() => {
        // Blocked storage: nothing to remove, and the app must still load.
      });
    recoverWithoutWorker();
    return;
  }
  if (!shouldRegisterServiceWorker({ isProd: import.meta.env.PROD, hasServiceWorker })) {
    recoverWithoutWorker();
    return;
  }

  const instance = new Workbox('/sw.js', { scope: '/' });
  workbox = instance;
  window.addEventListener('vite:preloadError', recoverFromMissingChunk);

  instance.addEventListener('waiting', () => setStatus('update-available'));

  instance.addEventListener('controlling', (event) => {
    if (!event.isUpdate) {
      setStatus('idle');
      return;
    }
    // Only the operator's Reload may replace a running page. A plain load can
    // also report `isUpdate` when an active worker already controls the tab;
    // reloading there would loop.
    if (status === 'applying') {
      // One reload after the new worker takes control. The page that reloads
      // is served by the new precache, so shell and chunks stay in one build.
      reloadAfterActivation();
    } else {
      // Another window accepted the update. Keep offering Reload here; it
      // reloads directly because no worker is left waiting.
      buildReplaced = true;
      setStatus('update-available');
    }
  });

  instance
    .register()
    .then((reg) => {
      if (!reg) return;
      registration = reg;

      const checkForUpdate = () => {
        reg.update().catch(() => {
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
      window.removeEventListener('vite:preloadError', recoverFromMissingChunk);
      recoverWithoutWorker();
      workbox = null;
      setStatus('idle');
    });
}

/**
 * Apply an update on the operator's Reload. A controlled page reloads on the
 * worker's `controlling`; an uncontrolled one never sees that event, so it
 * reloads when the waiting worker activates.
 */
export function applyServiceWorkerUpdate(): void {
  if (!workbox) return;

  const waiting = registration?.waiting ?? null;
  if (!waiting) {
    // Another window already activated the update, so there is nothing to
    // skip. The reload picks up the new worker's shell and chunks.
    reloadPage();
    return;
  }

  setStatus('applying');
  if (!navigator.serviceWorker.controller) {
    waiting.addEventListener('statechange', () => {
      if (waiting.state === 'activated' && status === 'applying') reloadAfterActivation();
      if (waiting.state === 'redundant') setStatus('update-available');
    });
  }
  workbox.messageSkipWaiting();
}
