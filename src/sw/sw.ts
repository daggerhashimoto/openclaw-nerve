/// <reference lib="webworker" />
/**
 * Nerve service worker entry point.
 *
 * Built by `vite-plugin-pwa` in injectManifest mode: Workbox replaces
 * `self.__WB_MANIFEST` with the build's precache manifest. Caching policy
 * lives in `./caching.ts`; this file only wires lifecycle and routes.
 *
 * Update policy (docs/PWA.md): the worker never calls `skipWaiting()` on
 * install. The app prompts, and on Reload posts `SKIP_WAITING`; activation
 * then replaces the previous build's precache.
 *
 * Web push lives in `./push.ts` (`registerPushHandlers()`, called below). It
 * owns `push`, `notificationclick` and `pushsubscriptionchange` and does not
 * change the routes or precache policy.
 */

import { cleanupOutdatedCaches, precacheAndRoute } from 'workbox-precaching';
import type { PrecacheEntry } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import {
  handleNavigationRequest,
  isNavigationRequest,
  registerCachingRoutes,
} from './caching';
import { registerPushHandlers } from './push';

declare let self: ServiceWorkerGlobalScope;

const precacheManifest = (
  self as unknown as { __WB_MANIFEST: Array<PrecacheEntry | string> }
).__WB_MANIFEST;

// Navigations before precache: the offline page must win over the precached
// shell for a navigation request, so a stale index.html is never served.
registerRoute(
  ({ url, request }) => isNavigationRequest(url, request.mode),
  ({ request }) => handleNavigationRequest(request),
);

precacheAndRoute(precacheManifest);

// Drop precache entries from builds older than the one that just activated.
cleanupOutdatedCaches();

// Bounded runtime caches for fonts and icons (never /api or /ws).
registerCachingRoutes(self.location.origin);

// Push notifications (incoming agent calls and notices). Independent of caching.
registerPushHandlers(self);

// The app posts this only after the operator accepts "Update available".
self.addEventListener('message', (event) => {
  const data = event.data as { type?: string } | null;
  if (data?.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting());
  }
});
