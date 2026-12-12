/**
 * useAuth — React hook for authentication state management.
 *
 * Checks `/api/auth/status` on mount and provides login/logout functions.
 * When auth is disabled server-side, immediately resolves to 'authenticated'.
 * `showLoginIfSessionEnded` asks again while the app is open.
 */

import { useState, useCallback, useEffect, useSyncExternalStore } from 'react';
import { clearClientSessionState } from '@/pwa/session';
import { clearComposerDrafts } from '@/features/chat/composerDrafts';
import { releasePushForSignOut } from '@/push/subscription';

export type AuthState = 'loading' | 'authenticated' | 'login' | 'error' | 'signing-out' | 'sign-out-pending';

const SIGN_OUT_KEY = 'nerve:sign-out-pending';
let authGeneration = 0;
let usesGatewayToken = false;
let signOutRequest: Promise<void> | null = null;
let cleanupPending = Promise.resolve();
let loginMethodKnown = false;

function clearSession() {
  // Clear local text immediately, then await every overlapping cache cleanup.
  cleanupPending = Promise.all([cleanupPending, clearClientSessionState()]).then(() => undefined);
  return cleanupPending;
}

function pendingSignOut(value?: boolean): boolean {
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    try {
      const storage = window[name];
      if (value === true) {
        storage.setItem(SIGN_OUT_KEY, '1');
        return true;
      }
      if (value === false) storage.removeItem(SIGN_OUT_KEY);
      else if (storage.getItem(SIGN_OUT_KEY)) return true;
    } catch {
      // When persistent storage is blocked, try to protect this tab across reloads.
    }
  }
  return false;
}

/** Minimal external store so the initial auth check doesn't trigger cascading renders. */
let authSnapshot: AuthState = 'loading';
const listeners = new Set<() => void>();
function setAuthSnapshot(s: AuthState) {
  authSnapshot = s;
  listeners.forEach(l => l());
}
const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };
const getSnapshot = () => authSnapshot;

async function checkInitialAuthStatus(): Promise<void> {
  if (pendingSignOut()) return signOut();
  const generation = ++authGeneration;
  try {
    const r = await fetch('/api/auth/status');
    if (generation !== authGeneration) return;
    if (r.status >= 500) {
      setAuthSnapshot('error');
      return;
    }
    if (!r.ok) {
      setAuthSnapshot('login');
      return;
    }
    const data = await r.json().catch(() => null);
    if (generation !== authGeneration) return;
    if (!data || typeof data.authEnabled !== 'boolean') {
      setAuthSnapshot('error');
      return;
    }
    usesGatewayToken = data.loginMethod === 'gateway-token';
    if (data.authEnabled && !data.authenticated) clearComposerDrafts();
    loginMethodKnown = true;
    setAuthSnapshot(!data.authEnabled || data.authenticated ? 'authenticated' : 'login');
  } catch {
    if (generation === authGeneration) setAuthSnapshot('error');
  }
}

function signOut(): Promise<void> {
  if (signOutRequest) return signOutRequest;
  ++authGeneration;
  pendingSignOut(true);
  setAuthSnapshot('signing-out');
  signOutRequest = finishSignOut().finally(() => { signOutRequest = null; });
  return signOutRequest;
}

async function finishSignOut(): Promise<void> {
  // Clear text and previews immediately. Cache Storage may take much longer.
  const cleanup = clearSession();
  // The push route still needs the cookie. This helper has its own deadline.
  await releasePushForSignOut().catch(() => undefined);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch('/api/auth/logout', {
      method: 'POST', credentials: 'include', signal: controller.signal,
    });
    if (!response.ok || (await response.json())?.ok !== true) {
      setAuthSnapshot('sign-out-pending');
      return;
    }
    await cleanup;
    if (!loginMethodKnown) {
      // A reload can resume sign-out before the initial status check ever ran.
      const status = await fetch('/api/auth/status', { signal: controller.signal });
      if (!status.ok) throw new Error('Could not load sign-in method');
      const data = await status.json();
      usesGatewayToken = data.loginMethod === 'gateway-token';
      loginMethodKnown = true;
    }
    pendingSignOut(false);
    setAuthSnapshot('login');
  } catch {
    await cleanup;
    setAuthSnapshot('sign-out-pending');
  } finally {
    clearTimeout(timeout);
  }
}

// Fire the initial auth check once (module-level, not inside an effect)
void checkInitialAuthStatus();

/**
 * Ask the server whether the session is still good and, when it says the session is gone
 * (signed out in another tab, expired, secret changed), show the login page. A failed or
 * unreadable answer says nothing about the session, so it changes nothing.
 */
export async function showLoginIfSessionEnded(): Promise<void> {
  if (authSnapshot !== 'authenticated') return;
  const generation = authGeneration;
  try {
    const r = await fetch('/api/auth/status', { credentials: 'include' });
    if (!r.ok) return;
    const data = await r.json();
    if (generation === authGeneration && data?.authEnabled === true && data.authenticated === false) {
      const ended = ++authGeneration;
      usesGatewayToken = data.loginMethod === 'gateway-token';
      setAuthSnapshot('loading');
      await clearSession();
      if (ended === authGeneration) setAuthSnapshot('login');
    }
  } catch {
    // Network trouble, or an answer that is not the status: leave things as they are.
  }
}

/** Message for a 429 from the auth rate limiter, naming the wait when the server gave one. */
function rateLimitMessage(retryAfter: string | null): string {
  // The limiter sends whole seconds; anything else (missing, zero, a date) gets the generic copy.
  const seconds = retryAfter !== null && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter) : 0;
  if (seconds > 0) {
    return `Too many attempts. Try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`;
  }
  return 'Too many attempts. Wait a minute and try again.';
}

export function useAuth() {
  const state = useSyncExternalStore(subscribe, getSnapshot);
  const [error, setError] = useState('');

  const login = useCallback(async (password: string) => {
    if (authSnapshot !== 'login') return;
    const generation = ++authGeneration;
    setError('');
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
        credentials: 'include',
      });
      // The rate limiter answers 429 with a plain-text body, so check the status before parsing.
      if (res.status === 429) {
        setError(rateLimitMessage(res.headers.get('Retry-After')));
        return;
      }
      // A non-JSON body (a proxy error page, say) must not read as a lost connection
      // unless it is a 5xx, which is what a gateway that cannot reach Nerve returns.
      const data = await res.json().catch(() => null);
      if (generation !== authGeneration) return;
      if (data?.ok) {
        clearComposerDrafts();
        setAuthSnapshot('authenticated');
      } else if (data?.error) {
        setError(data.error);
      } else {
        setError(res.status >= 500 ? 'Unable to connect to server' : 'Login failed');
      }
    } catch {
      setError('Unable to connect to server');
    }
  }, []);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== SIGN_OUT_KEY || signOutRequest) return;
      const generation = ++authGeneration;
      if (event.newValue) {
        setAuthSnapshot('sign-out-pending');
        void clearSession();
      } else {
        void cleanupPending.then(() => {
          if (generation === authGeneration && !signOutRequest) setAuthSnapshot('login');
        });
      }
    };
    const onOnline = () => {
      if (authSnapshot === 'sign-out-pending') void signOut();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('online', onOnline);
    };
  }, []);

  const retry = useCallback(async () => {
    setError('');
    if (authSnapshot === 'sign-out-pending') return signOut();
    setAuthSnapshot('loading');
    await checkInitialAuthStatus();
  }, []);

  return { state, error, login, logout: signOut, retry, usesGatewayToken };
}
