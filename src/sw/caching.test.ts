import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OFFLINE_FALLBACK_URL,
  createRuntimeCacheRules,
  handleNavigationRequest,
  isCacheExcluded,
  isNavigationRequest,
  isRuntimeRuleMatch,
} from './caching';

const ORIGIN = 'https://nerve.example';
const rules = createRuntimeCacheRules(ORIGIN);

function url(path: string): URL {
  return new URL(path, ORIGIN);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('isCacheExcluded', () => {
  it.each([
    '/api',
    '/api/',
    '/api/auth/status',
    '/api/sessions/agent-main/messages',
    '/api/chat-media/abc',
    '/health',
    '/ws',
    '/ws/terminal',
  ])('excludes %s from every cache', (path) => {
    expect(isCacheExcluded(url(path))).toBe(true);
  });

  it('excludes WebSocket schemes', () => {
    expect(isCacheExcluded(new URL('wss://nerve.example/ws'))).toBe(true);
    expect(isCacheExcluded(new URL('ws://nerve.example/ws'))).toBe(true);
  });

  it.each(['/', '/index.html', '/assets/index-AbCdEf1.js', '/fonts/ibm/IBMPlexMono.woff2'])(
    'allows static asset %s',
    (path) => {
      expect(isCacheExcluded(url(path))).toBe(false);
    },
  );

  it('does not confuse a path starting with "api" for the API prefix', () => {
    expect(isCacheExcluded(url('/apiary'))).toBe(false);
  });
});

describe('runtime cache rules', () => {
  it('never matches an excluded URL, even if a rule test would', () => {
    const overlyBroad = {
      cacheName: 'test',
      strategy: 'cache-first' as const,
      maxEntries: 1,
      maxAgeSeconds: 1,
      test: () => true,
    };
    expect(isRuntimeRuleMatch(overlyBroad, url('/api/auth/status'), 'GET')).toBe(false);
    expect(isRuntimeRuleMatch(overlyBroad, url('/ws'), 'GET')).toBe(false);
    expect(isRuntimeRuleMatch(overlyBroad, url('/api/sessions'), 'POST')).toBe(false);
    expect(isRuntimeRuleMatch(overlyBroad, url('/assets/app-abc123.js'), 'GET')).toBe(true);
  });

  it('has no rule that matches any /api URL', () => {
    const apiPaths = ['/api', '/api/auth/status', '/api/auth/logout', '/api/sessions/1', '/health', '/ws'];
    for (const rule of rules) {
      for (const path of apiPaths) {
        expect(isRuntimeRuleMatch(rule, url(path), 'GET'), `${rule.cacheName} matched ${path}`).toBe(false);
      }
    }
  });

  it('caches self-hosted fonts and icons with bounded stores', () => {
    const fonts = rules.find((rule) => rule.cacheName === 'nerve-fonts');
    const icons = rules.find((rule) => rule.cacheName === 'nerve-icons');

    expect(fonts && isRuntimeRuleMatch(fonts, url('/fonts/ibm-plex-mono/IBMPlexMono-Regular.woff2'), 'GET')).toBe(true);
    expect(icons && isRuntimeRuleMatch(icons, url('/icons/icon-192.png'), 'GET')).toBe(true);
    expect(icons && isRuntimeRuleMatch(icons, url('/favicon.svg'), 'GET')).toBe(true);

    for (const rule of rules) {
      expect(rule.maxEntries).toBeGreaterThan(0);
      expect(rule.maxAgeSeconds).toBeGreaterThan(0);
    }
  });

  it('caches Google Fonts assets from their own hosts only', () => {
    const css = rules.find((rule) => rule.cacheName === 'nerve-google-font-styles');
    const font = rules.find((rule) => rule.cacheName === 'nerve-google-fonts');

    expect(css?.test(new URL('https://fonts.googleapis.com/css2?family=Inter'))).toBe(true);
    expect(font?.test(new URL('https://fonts.gstatic.com/s/inter/v1/font.woff2'))).toBe(true);
    expect(css?.test(new URL('https://example.com/style.css'))).toBe(false);
  });
});

describe('navigation policy', () => {
  it('handles only navigations to non-API URLs', () => {
    expect(isNavigationRequest(url('/'), 'navigate')).toBe(true);
    expect(isNavigationRequest(url('/settings'), 'navigate')).toBe(true);
    expect(isNavigationRequest(url('/api/auth/status'), 'navigate')).toBe(false);
    expect(isNavigationRequest(url('/'), 'cors')).toBe(false);
  });

  it('serves the network response while online', async () => {
    const response = new Response('live');
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetchMock);

    const request = new Request(`${ORIGIN}/`);
    await expect(handleNavigationRequest(request)).resolves.toBe(response);
    expect(fetchMock).toHaveBeenCalledWith(request);
  });

  it('falls back to the precached offline page when the network fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    const offline = new Response('offline page');
    const matchOffline = vi.fn().mockResolvedValue(offline);

    const response = await handleNavigationRequest(new Request(`${ORIGIN}/`), matchOffline);

    expect(await response.text()).toBe('offline page');
    expect(matchOffline).toHaveBeenCalledWith(OFFLINE_FALLBACK_URL);
  });

  it('returns a plain 503, never the app shell, if the offline page is missing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));

    const response = await handleNavigationRequest(
      new Request(`${ORIGIN}/`),
      vi.fn().mockResolvedValue(undefined),
    );

    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('<div id="root">');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('retries the original navigation without guessing which service is down', () => {
    const html = readFileSync(resolve(__dirname, '../../public/offline.html'), 'utf8');
    expect(html).toContain('Can’t reach Nerve');
    expect(html).not.toContain('gateway');
    expect(html).toContain('min-height: 44px');
    expect(html).toContain('href=""');
    expect(html).toContain('/offline-retry.js');
    expect(readFileSync(resolve(__dirname, '../../public/offline-retry.js'), 'utf8')).toContain('window.location.reload()');
    expect(html).toContain('Try again');
    expect(html).not.toContain('id="root"');
  });
});
