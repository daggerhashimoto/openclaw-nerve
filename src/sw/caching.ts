/**
 * Caching policy for the Nerve service worker.
 *
 * Kept in its own module so the policy can be unit-tested in Node and so a
 * later push task can add handlers to the worker without touching routes.
 *
 * Rules:
 * - Navigations are network-only; when the network fails they get the
 *   precached `/offline.html` page. HTML is never served from a cache while
 *   the network works, so a deploy always reaches an online client.
 * - `/api/*`, `/health`, WebSocket traffic and non-GET requests are never
 *   cached. API responses are per-session and must come from the network.
 * - Fonts and icons are cache-first / stale-while-revalidate with bounded
 *   stores; they are immutable or low-risk, never user data.
 */

import { registerRoute } from 'workbox-routing';
import { CacheFirst, StaleWhileRevalidate } from 'workbox-strategies';
import { ExpirationPlugin } from 'workbox-expiration';
import { CacheableResponsePlugin } from 'workbox-cacheable-response';
import { matchPrecache } from 'workbox-precaching';

/** Static page shown for a navigation that cannot reach Nerve. */
export const OFFLINE_FALLBACK_URL = '/offline.html';

const DAY_SECONDS = 24 * 60 * 60;
const YEAR_SECONDS = 365 * DAY_SECONDS;

/**
 * True for requests the worker must never answer from (or write to) a cache.
 * Covers the API, health checks, and WebSocket schemes.
 */
export function isCacheExcluded(url: URL): boolean {
  if (url.protocol === 'ws:' || url.protocol === 'wss:') return true;

  const path = url.pathname;
  if (path === '/api' || path.startsWith('/api/')) return true;
  if (path === '/health') return true;
  if (path === '/ws' || path.startsWith('/ws/')) return true;

  return false;
}

export type RuntimeCacheStrategy = 'cache-first' | 'stale-while-revalidate';

export interface RuntimeCacheRule {
  readonly cacheName: string;
  readonly strategy: RuntimeCacheStrategy;
  readonly maxEntries: number;
  readonly maxAgeSeconds: number;
  readonly test: (url: URL) => boolean;
}

/**
 * Runtime cache rules, parameterised by the app origin so tests can exercise
 * them without a worker global. Precache handles build output; these rules
 * cover fonts and icons fetched at runtime (including Google Fonts).
 */
export function createRuntimeCacheRules(appOrigin: string): readonly RuntimeCacheRule[] {
  const sameOrigin = (url: URL) => url.origin === appOrigin;

  return [
    {
      cacheName: 'nerve-fonts',
      strategy: 'cache-first',
      maxEntries: 30,
      maxAgeSeconds: YEAR_SECONDS,
      test: (url) => sameOrigin(url) && url.pathname.startsWith('/fonts/'),
    },
    {
      cacheName: 'nerve-google-fonts',
      strategy: 'cache-first',
      maxEntries: 30,
      maxAgeSeconds: YEAR_SECONDS,
      test: (url) => url.hostname === 'fonts.gstatic.com',
    },
    {
      cacheName: 'nerve-icons',
      strategy: 'stale-while-revalidate',
      maxEntries: 60,
      maxAgeSeconds: 30 * DAY_SECONDS,
      test: (url) =>
        sameOrigin(url) &&
        (url.pathname.startsWith('/icons/') ||
          url.pathname === '/favicon.svg' ||
          url.pathname === '/favicon-32.png' ||
          url.pathname === '/favicon-256.png'),
    },
    {
      cacheName: 'nerve-google-font-styles',
      strategy: 'stale-while-revalidate',
      maxEntries: 10,
      maxAgeSeconds: 30 * DAY_SECONDS,
      test: (url) => url.hostname === 'fonts.googleapis.com',
    },
  ];
}

/**
 * A runtime rule only matches GET requests for URLs the exclusion policy
 * allows. This is the single gate every runtime route goes through, so an
 * `/api/*` URL can never be cached even if a rule's test is too broad.
 */
export function isRuntimeRuleMatch(rule: RuntimeCacheRule, url: URL, method: string): boolean {
  return method === 'GET' && !isCacheExcluded(url) && rule.test(url);
}

/** Navigations are handled by the network, with `offline.html` as fallback. */
export function isNavigationRequest(url: URL, mode: string): boolean {
  return mode === 'navigate' && !isCacheExcluded(url);
}

/**
 * Network-only navigation handler. No HTML is written to a runtime cache:
 * the only cached response used here is the dedicated offline page.
 *
 * `matchOffline` is injectable so tests can exercise the fallback without a
 * worker global; production uses Workbox's revision-aware `matchPrecache`.
 */
export async function handleNavigationRequest(
  request: Request,
  matchOffline: (url: string) => Promise<Response | undefined> = matchPrecache,
): Promise<Response> {
  try {
    return await fetch(request);
  } catch {
    try {
      const fallback = await matchOffline(OFFLINE_FALLBACK_URL);
      if (fallback) return fallback;
    } catch {
      // A broken cache lookup falls through to the plain response below.
    }

    return new Response('Can’t reach Nerve. Check your connection and try again.', {
      status: 503,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }
}

/** Register the bounded runtime caches. Called once by the worker entry. */
export function registerCachingRoutes(appOrigin: string): void {
  for (const rule of createRuntimeCacheRules(appOrigin)) {
    const plugins = [
      new ExpirationPlugin({
        maxEntries: rule.maxEntries,
        maxAgeSeconds: rule.maxAgeSeconds,
        purgeOnQuotaError: true,
      }),
      new CacheableResponsePlugin({ statuses: [0, 200] }),
    ];
    const strategy =
      rule.strategy === 'cache-first'
        ? new CacheFirst({ cacheName: rule.cacheName, plugins })
        : new StaleWhileRevalidate({ cacheName: rule.cacheName, plugins });

    registerRoute(
      ({ url, request }) => isRuntimeRuleMatch(rule, url, request.method),
      strategy,
    );
  }
}
