/**
 * Does a Nerve native app ring for calls on this phone itself?
 *
 * When the phone is registered with Nerve for call pushes, the Android and iOS
 * apps ring an agent's call natively (the system call UI), also while Nerve is
 * open in front. The incoming call sheet's own ringtone would then play over
 * it, so the sheet stays quiet while the app says it rings.
 *
 * The page asks at boot with `{ type: 'native-ring-query' }` through
 * `window.NerveAndroid` (the iOS app exposes the same bridge). The app answers
 * with the `nerve-android:native-ring` event, `{ on }`, and sends it again
 * whenever the answer may have changed (back from the setup screen, after a
 * registration attempt). Until the app says `on: true` the page rings: an
 * older app never answers, and outside the app nothing here runs. The sheet's
 * Silence, and Answer or Decline, quiet the app's ring with
 * `{ type: 'ring-silence', id }`.
 */

import { useSyncExternalStore } from 'react';
import { getAndroidAudioBridge } from '@/features/voice-call/androidAudioRoute';
import { isNerveNativeApp } from '@/pwa/nerveAndroid';

export const NATIVE_RING_EVENT = 'nerve-android:native-ring';

let nativeRings = false;
let watching: Window | null = null;
const subscribers = new Set<() => void>();

function onNativeRing(event: Event): void {
  const on = (event as CustomEvent<{ on?: unknown }>).detail?.on;
  if (typeof on !== 'boolean' || on === nativeRings) return;
  nativeRings = on;
  subscribers.forEach((notify) => notify());
}

/** At boot, inside the app: listen for the app's answer, and ask for it. */
export function watchNativeRinging(win: Window = window): void {
  if (!isNerveNativeApp(win.navigator.userAgent)) return;
  const bridge = getAndroidAudioBridge(win);
  if (!bridge) return;
  if (watching !== win) {
    watching?.removeEventListener(NATIVE_RING_EVENT, onNativeRing);
    win.addEventListener(NATIVE_RING_EVENT, onNativeRing);
    watching = win;
  }
  bridge.postMessage(JSON.stringify({ type: 'native-ring-query' }));
}

function subscribe(notify: () => void): () => void {
  subscribers.add(notify);
  return () => subscribers.delete(notify);
}

/** True while the Android app says it rings for calls itself. */
export function useNativeRinging(): boolean {
  return useSyncExternalStore(subscribe, () => nativeRings, () => false);
}

/** Stop the app's ringtone for call `id`; its call notification stays until the call ends. */
export function silenceNativeRing(id: string, win: Window = window): void {
  getAndroidAudioBridge(win)?.postMessage(JSON.stringify({ type: 'ring-silence', id }));
}
