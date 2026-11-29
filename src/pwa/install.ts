/**
 * Install prompt state.
 *
 * Captures `beforeinstallprompt` (Chromium/Android), tracks `appinstalled`
 * and standalone display mode, and detects iOS where installation is manual
 * (Share → Add to Home Screen). The Settings row hides when the app is
 * already installed or the browser cannot install it.
 */

import { useSyncExternalStore } from 'react';

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform?: string }>;
}

export type InstallPromptState =
  | { mode: 'unavailable' }
  | { mode: 'installed' }
  | { mode: 'prompt' }
  | { mode: 'ios-guidance' };

type NavigatorWithStandalone = Navigator & { standalone?: boolean };

let promptEvent: BeforeInstallPromptEvent | null = null;
let initialized = false;
let accepted = false;
let state: InstallPromptState = { mode: 'unavailable' };

const listeners = new Set<() => void>();

export function getInstallState(): InstallPromptState {
  return state;
}

export function subscribeInstallState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Pure UA/platform check, exported for tests. */
export function isIosDevice(userAgent: string, maxTouchPoints = 0): boolean {
  const isIosUserAgent = /iPad|iPhone|iPod/.test(userAgent);
  // iPadOS reports a desktop Mac UA but exposes multiple touch points.
  const isIpadOs = /Macintosh/.test(userAgent) && maxTouchPoints > 1;
  return isIosUserAgent || isIpadOs;
}

/** True when the page runs as an installed app (or iOS standalone). */
export function isStandaloneDisplay(win: Window): boolean {
  const navigatorWithStandalone = win.navigator as NavigatorWithStandalone;
  if (navigatorWithStandalone.standalone === true) return true;
  if (typeof win.matchMedia !== 'function') return false;
  return win.matchMedia('(display-mode: standalone)').matches;
}

function computeState(win: Window): InstallPromptState {
  if (accepted || isStandaloneDisplay(win)) return { mode: 'installed' };
  if (promptEvent) return { mode: 'prompt' };
  if (isIosDevice(win.navigator.userAgent, win.navigator.maxTouchPoints ?? 0)) {
    return { mode: 'ios-guidance' };
  }
  return { mode: 'unavailable' };
}

function refresh(win: Window): void {
  const next = computeState(win);
  if (next.mode === state.mode) return;
  state = next;
  listeners.forEach((listener) => listener());
}

/**
 * Starts listening for install events. Call once at startup. Returns a
 * cleanup that restores the module's initial state (used by tests).
 */
export function initInstallPrompt(win: Window = window): () => void {
  if (initialized) return () => {};
  initialized = true;

  const onBeforeInstallPrompt = (event: Event) => {
    event.preventDefault();
    promptEvent = event as BeforeInstallPromptEvent;
    refresh(win);
  };

  const onAppInstalled = () => {
    accepted = true;
    promptEvent = null;
    refresh(win);
  };

  const displayMode = typeof win.matchMedia === 'function'
    ? win.matchMedia('(display-mode: standalone)')
    : null;
  const onDisplayModeChange = () => refresh(win);

  win.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
  win.addEventListener('appinstalled', onAppInstalled);
  displayMode?.addEventListener?.('change', onDisplayModeChange);

  refresh(win);

  return () => {
    win.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    win.removeEventListener('appinstalled', onAppInstalled);
    displayMode?.removeEventListener?.('change', onDisplayModeChange);
    promptEvent = null;
    initialized = false;
    accepted = false;
    refresh(win);
  };
}

/**
 * Shows the browser's install dialog. `beforeinstallprompt` can be used once.
 */
export async function promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  const event = promptEvent;
  if (!event) return 'unavailable';

  promptEvent = null;
  try {
    await event.prompt();
    const choice = await event.userChoice;
    if (choice.outcome === 'accepted') accepted = true;
    return choice.outcome;
  } catch {
    return 'unavailable';
  } finally {
    if (typeof window !== 'undefined') refresh(window);
  }
}

/** React binding for the install state. */
export function useInstallState(): InstallPromptState {
  return useSyncExternalStore(subscribeInstallState, getInstallState, getInstallState);
}
