/**
 * Earpiece or loudspeaker for calls inside the Nerve Android app.
 *
 * The app injects `window.NerveAndroid` (an androidx.webkit message listener
 * that only accepts messages from the Nerve origin) and starts every call on
 * the earpiece, or on a connected headset. The page asks for the loudspeaker
 * with `{ type: 'audio-route', speaker }` and learns the current route from the
 * `nerve-android:audio-route` event the app dispatches. In a browser the
 * bridge is absent and nothing here renders or sends.
 */

import { useCallback, useEffect, useState } from 'react';

export const AUDIO_ROUTE_EVENT = 'nerve-android:audio-route';

export interface AndroidAudioBridge {
  postMessage(message: string): void;
}

/** The app's message channel, or null outside the Android app. */
export function getAndroidAudioBridge(win: Window = window): AndroidAudioBridge | null {
  const bridge = (win as unknown as { NerveAndroid?: Partial<AndroidAudioBridge> }).NerveAndroid;
  return bridge && typeof bridge.postMessage === 'function' ? (bridge as AndroidAudioBridge) : null;
}

export interface AndroidAudioRoute {
  /** True inside the Android app, where the speaker control applies. */
  available: boolean;
  /** True while the call plays on the loudspeaker. */
  speaker: boolean;
  setSpeaker(on: boolean): void;
}

/**
 * Follow the app's audio route while `active` (a call is up) and switch it.
 * Asks the app for the current route whenever the call becomes active, so a
 * page that reloads mid-call shows the right state.
 */
export function useAndroidAudioRoute(active: boolean, win: Window = window): AndroidAudioRoute {
  const [bridge] = useState(() => getAndroidAudioBridge(win));
  const [speaker, setSpeakerState] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    const onRoute = (event: Event) => {
      const detail = (event as CustomEvent<{ speaker?: unknown }>).detail;
      if (typeof detail?.speaker === 'boolean') setSpeakerState(detail.speaker);
    };
    win.addEventListener(AUDIO_ROUTE_EVENT, onRoute);
    if (active) bridge.postMessage(JSON.stringify({ type: 'audio-route-query' }));
    return () => win.removeEventListener(AUDIO_ROUTE_EVENT, onRoute);
  }, [bridge, active, win]);

  const setSpeaker = useCallback((on: boolean) => {
    if (!bridge) return;
    setSpeakerState(on);
    bridge.postMessage(JSON.stringify({ type: 'audio-route', speaker: on }));
  }, [bridge]);

  return { available: bridge !== null, speaker, setSpeaker };
}
